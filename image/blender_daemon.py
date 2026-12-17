import bpy, bmesh, math, os, sys, json, time, io, socket, struct, contextlib, traceback, hashlib, uuid
from mathutils import Vector, Euler, Matrix
from mathutils.bvhtree import BVHTree

SOCK_PATH = "/tmp/unblender.sock"
os.makedirs("/work/assets", exist_ok=True)
os.makedirs("/work/out", exist_ok=True)
os.makedirs("/tmp/ub_undo", exist_ok=True)

# Pre-warm numpy + glTF importer/exporter BEFORE snapshot so first call is instant!
import numpy as np
try:
    import io_scene_gltf2
    from io_scene_gltf2.blender.exp import export as _gltf_exp
    from io_scene_gltf2.blender.imp import gltf2_blender_gltf as _gltf_imp
except Exception as e:
    print("[daemon] glTF pre-import note:", e, flush=True)

STATE = {
    "scene_id": uuid.uuid4().hex[:8],
    "revision": 0,
    "cuts": [],
    "hdri": None,
    "undo_idx": 0,
}

def _all_descendants(obj):
    out = [obj]
    for c in obj.children:
        out.extend(_all_descendants(c))
    return out

def _visible_meshes(objs):
    out = []
    for o in objs:
        if o.type != 'MESH' or o.hide_viewport or o.hide_render:
            continue
        if len(o.data.vertices) == 0:
            continue
        out.append(o)
    return out

def _world_bbox(objs, depsgraph=None):
    mins = Vector((1e9, 1e9, 1e9))
    maxs = Vector((-1e9, -1e9, -1e9))
    found = False
    if depsgraph is None:
        bpy.context.view_layer.update()
        depsgraph = bpy.context.evaluated_depsgraph_get()
    for o in _visible_meshes(objs):
        eo = o.evaluated_get(depsgraph)
        for corner in eo.bound_box:
            wc = eo.matrix_world @ Vector(corner)
            mins.x = min(mins.x, wc.x); mins.y = min(mins.y, wc.y); mins.z = min(mins.z, wc.z)
            maxs.x = max(maxs.x, wc.x); maxs.y = max(maxs.y, wc.y); maxs.z = max(maxs.z, wc.z)
            found = True
    if not found:
        return Vector((0,0,0)), Vector((0,0,0))
    return mins, maxs

class UnblenderHelpers:
    def reset(self):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.context.scene.render.fps = 24
        bpy.context.scene.frame_start = 1
        bpy.context.scene.frame_end = 96
        STATE["scene_id"] = uuid.uuid4().hex[:8]
        STATE["cuts"] = []
        STATE["hdri"] = None

    def import_asset(self, asset_id, name=None, location=(0,0,0), rotation_deg=(0,0,0), target_height=None, target_width=None, target_depth=None, max_dim=None, scale=1.0):
        asset_dir = f"/work/assets/{asset_id}"
        if not os.path.isdir(asset_dir):
            raise FileNotFoundError(f"Asset '{asset_id}' not staged. Call import_asset tool first.")
        model_path = None
        for fn in sorted(os.listdir(asset_dir)):
            if fn.endswith(".glb") or fn.endswith(".gltf"):
                model_path = os.path.join(asset_dir, fn)
                break
        if not model_path:
            raise FileNotFoundError(f"No .glb/.gltf found in {asset_dir}")

        before = set(bpy.data.objects)
        bpy.ops.import_scene.gltf(filepath=model_path)
        new_objs = [o for o in bpy.data.objects if o not in before]
        if not new_objs:
            raise RuntimeError(f"glTF import produced 0 objects for {asset_id}")

        new_set = set(new_objs)
        roots = [o for o in new_objs if o.parent not in new_set]

        wrapper = bpy.data.objects.new(name or asset_id, None)
        bpy.context.collection.objects.link(wrapper)
        for r in roots:
            r.parent = wrapper

        mins, maxs = _world_bbox(new_objs)
        w = max(1e-4, maxs.x - mins.x)
        d = max(1e-4, maxs.y - mins.y)
        h = max(1e-4, maxs.z - mins.z)
        if target_height is not None:
            s = float(target_height) / h
        elif target_width is not None:
            s = float(target_width) / w
        elif target_depth is not None:
            s = float(target_depth) / d
        else:
            s = float(scale)
        if max_dim is not None:
            clamp = float(max_dim) / max(w, d, h)
            has_target = target_height is not None or target_width is not None or target_depth is not None
            s = min(s, clamp) if has_target else clamp
        wrapper.scale = (s, s, s)
        bpy.context.view_layer.update()

        mins, maxs = _world_bbox(new_objs)
        cx = (mins.x + maxs.x) * 0.5
        cy = (mins.y + maxs.y) * 0.5
        offset = Vector((-cx, -cy, -mins.z))
        for r in roots:
            r.location += offset / s
        bpy.context.view_layer.update()

        wrapper.rotation_euler = tuple(math.radians(a) for a in rotation_deg)
        wrapper.location = Vector(location)
        bpy.context.view_layer.update()
        mins2, maxs2 = _world_bbox(new_objs)
        print(f"[ub.import_asset] {wrapper.name} ({asset_id}): size=({maxs2.x-mins2.x:.2f}, {maxs2.y-mins2.y:.2f}, {maxs2.z-mins2.z:.2f})m at {tuple(round(v,2) for v in location)}")
        return wrapper

    def import_texture(self, asset_id, name=None, scale=(1,1), rough_scale=1.0, normal_strength=1.0, color_tint=None):
        asset_dir = f"/work/assets/{asset_id}"
        if not os.path.isdir(asset_dir):
            raise FileNotFoundError(f"Texture '{asset_id}' not staged. Call import_asset tool first.")
        files = {os.path.splitext(fn)[0].lower(): os.path.join(asset_dir, fn) for fn in sorted(os.listdir(asset_dir))}
        if not any(k in files for k in ("diffuse", "arm", "rough", "normal", "metal")):
            raise FileNotFoundError(f"No PBR texture maps found in {asset_dir}")

        mat_name = name or f"{asset_id}_mat"
        m = bpy.data.materials.get(mat_name) or bpy.data.materials.new(mat_name)
        m.use_nodes = True
        nt = m.node_tree
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

        tc = nt.nodes.new("ShaderNodeTexCoord")
        mp = nt.nodes.new("ShaderNodeMapping")
        sx, sy = (float(scale[0]), float(scale[1])) if isinstance(scale, (tuple, list)) else (float(scale), float(scale))
        mp.inputs["Scale"].default_value = (sx, sy, 1.0)
        nt.links.new(tc.outputs["UV"], mp.inputs["Vector"])

        def load_tex(fp, srgb=False):
            img = bpy.data.images.load(fp, check_existing=True)
            img.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
            tn = nt.nodes.new("ShaderNodeTexImage")
            tn.image = img
            nt.links.new(mp.outputs["Vector"], tn.inputs["Vector"])
            return tn

        if "diffuse" in files:
            dt = load_tex(files["diffuse"], srgb=True)
            if color_tint is not None:
                mix = nt.nodes.new("ShaderNodeMix")
                mix.data_type = "RGBA"
                mix.blend_type = "MULTIPLY"
                mix.inputs[0].default_value = 1.0
                rgba_in = [s for s in mix.inputs if s.type == "RGBA"]
                rgba_out = [s for s in mix.outputs if s.type == "RGBA"][0]
                rgba_in[1].default_value = (*color_tint[:3], 1.0)
                nt.links.new(dt.outputs["Color"], rgba_in[0])
                nt.links.new(rgba_out, bsdf.inputs["Base Color"])
            else:
                nt.links.new(dt.outputs["Color"], bsdf.inputs["Base Color"])
        elif color_tint is not None:
            bsdf.inputs["Base Color"].default_value = (*color_tint[:3], 1.0)

        def wire_rough(sock):
            if abs(float(rough_scale) - 1.0) > 1e-3:
                mul = nt.nodes.new("ShaderNodeMath")
                mul.operation = "MULTIPLY"
                mul.use_clamp = True
                mul.inputs[1].default_value = float(rough_scale)
                nt.links.new(sock, mul.inputs[0])
                nt.links.new(mul.outputs["Value"], bsdf.inputs["Roughness"])
            else:
                nt.links.new(sock, bsdf.inputs["Roughness"])

        if "arm" in files:
            at = load_tex(files["arm"], srgb=False)
            sep = nt.nodes.new("ShaderNodeSeparateColor")
            nt.links.new(at.outputs["Color"], sep.inputs["Color"])
            wire_rough(sep.outputs["Green"])
            nt.links.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])
        else:
            if "rough" in files:
                wire_rough(load_tex(files["rough"], srgb=False).outputs["Color"])
            if "metal" in files:
                nt.links.new(load_tex(files["metal"], srgb=False).outputs["Color"], bsdf.inputs["Metallic"])

        if "normal" in files:
            ntex = load_tex(files["normal"], srgb=False)
            nmap = nt.nodes.new("ShaderNodeNormalMap")
            nmap.inputs["Strength"].default_value = float(normal_strength)
            nt.links.new(ntex.outputs["Color"], nmap.inputs["Color"])
            nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

        return m

    def add_cut(self, name, location, target, lens_mm=35, start_frame=1, end_frame=48):
        cam_data = bpy.data.cameras.get(name) or bpy.data.cameras.new(name)
        cam_data.lens = lens_mm
        cam_obj = bpy.data.objects.get(name)
        if not cam_obj:
            cam_obj = bpy.data.objects.new(name, cam_data)
            bpy.context.collection.objects.link(cam_obj)
        cam_obj.location = Vector(location)
        cam_obj.rotation_euler = (Vector(target) - Vector(location)).to_track_quat('-Z', 'Y').to_euler()
        bpy.context.scene.camera = cam_obj
        STATE["cuts"] = [c for c in STATE["cuts"] if c["name"] != name]
        STATE["cuts"].append({
            "name": name,
            "location": [round(v, 3) for v in location],
            "target": [round(v, 3) for v in target],
            "lens_mm": lens_mm,
            "start_frame": int(start_frame),
            "end_frame": int(end_frame),
        })
        STATE["cuts"].sort(key=lambda c: c["start_frame"])
        return cam_obj

    def set_hdri(self, asset_id, exposure=1.0, bg_blur=0.04):
        STATE["hdri"] = {"id": asset_id, "exposure": float(exposure), "bg_blur": float(bg_blur)}
        hdr_path = f"/work/assets/{asset_id}/{asset_id}.hdr"
        if os.path.isfile(hdr_path):
            world = bpy.context.scene.world or bpy.data.worlds.new("World")
            bpy.context.scene.world = world
            world.use_nodes = True
            nt = world.node_tree
            nt.nodes.clear()
            out = nt.nodes.new("ShaderNodeOutputWorld")
            bg = nt.nodes.new("ShaderNodeBackground")
            bg.inputs["Strength"].default_value = float(exposure)
            env = nt.nodes.new("ShaderNodeTexEnvironment")
            env.image = bpy.data.images.load(hdr_path, check_existing=True)
            nt.links.new(env.outputs["Color"], bg.inputs["Color"])
            nt.links.new(bg.outputs["Background"], out.inputs["Surface"])

    def add_light(self, name, type="POINT", location=(0,0,2), target=None, color=(1,1,1), energy=50.0, spot_deg=45.0, spot_blend=0.3, size=0.25):
        ltype = str(type).upper()
        if ltype not in ("POINT", "SPOT", "SUN", "AREA"):
            raise ValueError(f"Unsupported light type '{type}' (use POINT, SPOT, SUN, AREA)")
        ldata = bpy.data.lights.get(name) or bpy.data.lights.new(name, type=ltype)
        ldata.type = ltype
        ldata.color = tuple(float(c) for c in color[:3])
        ldata.energy = float(energy)
        if ltype == "SPOT":
            ldata.spot_size = math.radians(float(spot_deg))
            ldata.spot_blend = max(0.0, min(1.0, float(spot_blend)))
            ldata.shadow_soft_size = float(size)
        elif ltype == "AREA":
            ldata.size = float(size)
        elif ltype == "POINT":
            ldata.shadow_soft_size = float(size)
        lobj = bpy.data.objects.get(name)
        if not lobj:
            lobj = bpy.data.objects.new(name, ldata)
            bpy.context.collection.objects.link(lobj)
        else:
            lobj.data = ldata
        lobj.location = Vector(location)
        if target is not None:
            lobj.rotation_euler = (Vector(target) - Vector(location)).to_track_quat('-Z', 'Y').to_euler()
        return lobj

    def make_material(self, name, color=(0.8,0.8,0.8), rough=0.45, metal=0.0, emit_col=None, emit_str=0.0, roughness=None, metallic=None):
        r_val = float(roughness if roughness is not None else rough)
        m_val = float(metallic if metallic is not None else metal)
        m = bpy.data.materials.get(name) or bpy.data.materials.new(name)
        m.use_nodes = True
        bsdf = m.node_tree.nodes.get("Principled BSDF")
        bsdf.inputs["Base Color"].default_value = (*color[:3], 1.0)
        bsdf.inputs["Roughness"].default_value = r_val
        bsdf.inputs["Metallic"].default_value = m_val
        if emit_col is not None and emit_str > 0:
            bsdf.inputs["Emission Color"].default_value = (*emit_col[:3], 1.0)
            bsdf.inputs["Emission Strength"].default_value = emit_str
        return m

    def add_box(self, name, size, location, rotation_deg=(0,0,0), bevel=0.005, material=None):
        mesh = bpy.data.meshes.new(name)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0, calc_uvs=True)
        bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
        if bevel > 0:
            bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=2, affect='EDGES', clamp_overlap=True)
        bm.normal_update()
        uv_lay = bm.loops.layers.uv.verify()
        hx, hy, hz = float(size[0]) * 0.5, float(size[1]) * 0.5, float(size[2]) * 0.5
        for f in bm.faces:
            nx, ny, nz = abs(f.normal.x), abs(f.normal.y), abs(f.normal.z)
            for lp in f.loops:
                co = lp.vert.co
                if nz >= nx and nz >= ny:
                    lp[uv_lay].uv = (co.x + hx, co.y + hy)
                elif nx >= ny:
                    lp[uv_lay].uv = (co.y + hy, co.z + hz)
                else:
                    lp[uv_lay].uv = (co.x + hx, co.z + hz)
        bm.to_mesh(mesh)
        bm.free()
        for p in mesh.polygons: p.use_smooth = True
        obj.location = Vector(location)
        obj.rotation_euler = tuple(math.radians(a) for a in rotation_deg)
        if material:
            obj.data.materials.append(material)
        return obj

    def measure(self, name_a, name_b):
        """Measure world-space gap/overlap and exact mesh intersection between two objects (or asset wrappers)."""
        oa = bpy.data.objects.get(name_a)
        ob = bpy.data.objects.get(name_b)
        if not oa:
            raise ValueError(f"Object not found: {name_a}")
        if not ob:
            raise ValueError(f"Object not found: {name_b}")
        bpy.context.view_layer.update()
        deps = bpy.context.evaluated_depsgraph_get()
        ma = _visible_meshes(_all_descendants(oa))
        mb = _visible_meshes(_all_descendants(ob))
        if not ma or not mb:
            raise ValueError(f"Both '{name_a}' and '{name_b}' must contain at least one visible mesh.")
        mna, mxa = _world_bbox(ma, deps)
        mnb, mxb = _world_bbox(mb, deps)
        dx = max(0.0, max(mnb.x - mxa.x, mna.x - mxb.x))
        dy = max(0.0, max(mnb.y - mxa.y, mna.y - mxb.y))
        dz = max(0.0, max(mnb.z - mxa.z, mna.z - mxb.z))
        bbox_gap = math.sqrt(dx * dx + dy * dy + dz * dz)

        def build_bvh(meshes):
            verts, polys = [], []
            for m in meshes:
                eo = m.evaluated_get(deps)
                me = eo.to_mesh()
                try:
                    me.calc_loop_triangles()
                    base_i = len(verts)
                    mw = eo.matrix_world
                    for v in me.vertices:
                        verts.append(mw @ v.co)
                    for tri in me.loop_triangles:
                        polys.append((base_i + tri.vertices[0], base_i + tri.vertices[1], base_i + tri.vertices[2]))
                finally:
                    eo.to_mesh_clear()
            return BVHTree.FromPolygons(verts, polys)

        ba = build_bvh(ma)
        bb = build_bvh(mb)
        overlaps = len(ba.overlap(bb)) > 0
        min_dist = 0.0 if overlaps else bbox_gap
        res = {
            "a": name_a,
            "b": name_b,
            "overlaps": overlaps,
            "bbox_gap_m": round(bbox_gap, 4),
            "min_distance_m": round(min_dist, 4),
            "a_bounds": [[round(v, 4) for v in mna], [round(v, 4) for v in mxa]],
            "b_bounds": [[round(v, 4) for v in mnb], [round(v, 4) for v in mxb]],
        }
        print(f"[ub.measure] {name_a} <-> {name_b}: overlaps={overlaps}, bbox_gap={res['bbox_gap_m']}m")
        return res

ub = UnblenderHelpers()
ub.reset()

def _collect_lights():
    out = []
    for o in bpy.context.scene.objects:
        if o.type != 'LIGHT' or o.hide_viewport or not o.data:
            continue
        ld = o.data
        if ld.type not in ('POINT', 'SPOT', 'SUN', 'AREA'):
            continue
        mw = o.matrix_world
        pos = mw.translation
        d = (mw.to_3x3() @ Vector((0.0, 0.0, -1.0)))
        if d.length > 1e-6:
            d.normalize()
        else:
            d = Vector((0.0, 0.0, -1.0))
        entry = {
            "name": o.name,
            "type": ld.type,
            "color": [round(float(c), 4) for c in ld.color[:3]],
            "energy": round(float(ld.energy), 4),
            "pos": [round(float(v), 4) for v in pos],
            "dir": [round(float(v), 4) for v in d],
            "shadow": bool(getattr(ld, "use_shadow", True)),
        }
        if ld.type == 'SPOT':
            entry["spot_size"] = round(float(ld.spot_size), 4)
            entry["spot_blend"] = round(float(ld.spot_blend), 4)
        elif ld.type == 'AREA':
            entry["size"] = round(float(ld.size), 4)
        out.append(entry)
    return out

def _collect_world_bg():
    w = bpy.context.scene.world
    if not w:
        return None
    if w.use_nodes and w.node_tree:
        for n in w.node_tree.nodes:
            if n.type == 'BACKGROUND':
                c = n.inputs.get("Color")
                s = n.inputs.get("Strength")
                if c and not c.is_linked and s and not s.is_linked:
                    return [round(float(c.default_value[0]), 4), round(float(c.default_value[1]), 4), round(float(c.default_value[2]), 4), round(float(s.default_value), 4)]
    c = getattr(w, "color", None)
    if c and len(c) >= 3:
        return [round(float(c[0]), 4), round(float(c[1]), 4), round(float(c[2]), 4), 1.0]
    return None

def get_scene_summary(include_objects=True):
    cam = bpy.context.scene.camera
    base = {
        "scene_id": STATE["scene_id"],
        "revision": STATE["revision"],
        "active_camera": cam.name if cam else None,
        "total_meshes": sum(1 for o in bpy.data.objects if o.type in ('MESH', 'CURVE', 'FONT', 'SURFACE', 'META') and not o.hide_viewport),
        "has_animations": len(bpy.data.actions) > 0,
        "cuts": STATE["cuts"],
        "hdri": STATE["hdri"],
        "world_bg": _collect_world_bg() if not STATE["hdri"] else None,
        "lights": _collect_lights(),
        "frame_range": [bpy.context.scene.frame_start, bpy.context.scene.frame_end],
        "fps": bpy.context.scene.render.fps,
    }
    if not include_objects:
        return base
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    top_objs = [o for o in bpy.data.objects if o.parent is None]
    items = []
    total_meshes = 0
    for o in top_objs:
        desc = _all_descendants(o)
        meshes = _visible_meshes(desc)
        total_meshes += len(meshes)
        if o.type == 'EMPTY' and len(meshes) == 0:
            continue
        entry = {"name": o.name, "type": o.type, "location": [round(v, 3) for v in o.location], "mesh_count": len(meshes)}
        if meshes:
            mn, mx = _world_bbox(meshes, depsgraph)
            entry["bounds_min"] = [round(v, 3) for v in mn]
            entry["bounds_max"] = [round(v, 3) for v in mx]
            entry["size"] = [round(mx[k] - mn[k], 3) for k in range(3)]
        items.append(entry)
    base["top_objects"] = items
    base["total_meshes"] = total_meshes
    return base

def _extract_image_bytes(img):
    if img is None:
        return None, None
    try:
        if img.packed_file and img.packed_file.data:
            raw = bytes(img.packed_file.data)
            mime = "image/png" if raw[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg" if raw[:2] == b"\xff\xd8" else "image/webp" if raw[:4] == b"RIFF" else "application/octet-stream"
            return raw, mime
        fp = bpy.path.abspath(img.filepath_raw or img.filepath)
        if fp and os.path.isfile(fp):
            with open(fp, "rb") as f:
                raw = f.read()
            low = fp.lower()
            mime = "image/png" if low.endswith(".png") else "image/webp" if low.endswith(".webp") else "image/jpeg"
            return raw, mime
    except Exception:
        pass
    return None, None

def _trace_tex_node(sock, depth=0):
    if not sock or not sock.is_linked or depth > 4:
        return None
    src = sock.links[0].from_node
    if src.type == 'TEX_IMAGE' and src.image:
        return src
    if src.type in ('NORMAL_MAP', 'BUMP', 'SEPARATE_COLOR', 'SEPRGB', 'MAP_RANGE'):
        for name in ("Color", "Height", "Value"):
            inp = src.inputs.get(name)
            if inp and inp.is_linked:
                found = _trace_tex_node(inp, depth + 1)
                if found:
                    return found
    if src.type in ('MIX', 'MIX_RGB', 'MATH'):
        for si in src.inputs:
            if si.is_linked:
                found = _trace_tex_node(si, depth + 1)
                if found:
                    return found
    return None

def _trace_uv_scale(tex_node):
    if not tex_node:
        return [1.0, 1.0]
    vec = tex_node.inputs.get("Vector")
    if vec and vec.is_linked and vec.links[0].from_node.type == 'MAPPING':
        sc = vec.links[0].from_node.inputs.get("Scale")
        if sc:
            return [round(float(sc.default_value[0]), 4), round(float(sc.default_value[1]), 4)]
    return [1.0, 1.0]

PROCEDURAL_TEX_TYPES = {
    'TEX_NOISE', 'TEX_VORONOI', 'TEX_WAVE', 'TEX_GRADIENT', 'TEX_MUSGRAVE',
    'TEX_CHECKER', 'TEX_MAGIC', 'TEX_BRICK', 'TEX_GABOR', 'TEX_WHITE_NOISE',
}

def _trace_vertex_color_layer(sock, depth=0):
    if not sock or not sock.is_linked or depth > 4:
        return None
    src = sock.links[0].from_node
    if src.type == 'VERTEX_COLOR':
        return getattr(src, "layer_name", "") or ""
    if src.type == 'ATTRIBUTE':
        return getattr(src, "attribute_name", "") or ""
    if src.type in ('MIX', 'MIX_RGB', 'SEPARATE_COLOR', 'SEPRGB', 'HUE_SAT', 'BRIGHTCONTRAST', 'GAMMA'):
        for si in src.inputs:
            if si.is_linked:
                found = _trace_vertex_color_layer(si, depth + 1)
                if found is not None:
                    return found
    return None

def _find_procedural_nodes(mat):
    if not mat or not mat.use_nodes or not mat.node_tree:
        return []
    found = sorted({n.type for n in mat.node_tree.nodes if n.type in PROCEDURAL_TEX_TYPES and any(o.is_linked for o in n.outputs)})
    return found

def _top_ancestor_name(obj):
    cur = obj
    while cur.parent is not None:
        cur = cur.parent
    return cur.name

def export_ubm(out_path="/work/out/scene.ubm", cached_textures=None):
    """Fast binary mesh preview (UBM1) using C-backed NumPy foreach_get (~40x faster than io_scene_gltf2)."""
    t0 = time.time()
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    if os.path.exists(out_path):
        os.remove(out_path)

    bpy.context.view_layer.update()
    deps = bpy.context.evaluated_depsgraph_get()
    geom_types = ('MESH', 'CURVE', 'FONT', 'SURFACE', 'META')

    objs = [o for o in bpy.context.scene.objects if o.type in geom_types and o.visible_get()]
    if not objs:
        # Fallback for asset-library .blend files where collections are hidden from active scene
        objs = [o for o in bpy.data.objects if o.type in geom_types and not o.hide_viewport]

    cached_set = set(cached_textures or ())
    materials = []
    mat_map = {}
    mat_vc_layer = {}
    viewport_warnings = []
    textures = []
    tex_map = {}
    chunks = []
    offset = 0

    def pad4(n):
        return (4 - (n % 4)) % 4

    def push_bytes(b):
        nonlocal offset
        off = offset
        chunks.append(b)
        offset += len(b)
        p = pad4(len(b))
        if p:
            chunks.append(b"\x00" * p)
            offset += p
        return off

    def intern_tex(img, srgb=True):
        if img is None:
            return -1
        key = (img.name, bool(srgb))
        if key in tex_map:
            return tex_map[key]
        raw, mime = _extract_image_bytes(img)
        if not raw or mime == "application/octet-stream":
            tex_map[key] = -1
            return -1
        digest = hashlib.blake2b(raw[:4096] + raw[-4096:], digest_size=8).hexdigest()
        tkey = f"{img.name}:{len(raw)}:{digest}"
        cache_id = f"{tkey}:{1 if srgb else 0}"
        idx = len(textures)
        if cache_id in cached_set:
            textures.append({"key": tkey, "cached": True, "srgb": bool(srgb)})
        else:
            off = push_bytes(raw)
            textures.append({"key": tkey, "mime": mime, "off": off, "len": len(raw), "srgb": bool(srgb)})
        tex_map[key] = idx
        return idx

    def intern_mat(mat):
        key = mat.name if mat else "__default__"
        if key in mat_map:
            return mat_map[key]
        color = [0.72, 0.75, 0.80]
        alpha = 1.0
        rough = 0.50
        metal = 0.0
        emissive = [0.0, 0.0, 0.0]
        em_str = 0.0
        tex_idx = -1
        rough_idx = -1
        metal_idx = -1
        norm_idx = -1
        norm_scale = 1.0
        uv_scale = [1.0, 1.0]
        vc_layer = None
        if mat:
            proc = _find_procedural_nodes(mat)
            if proc and len(viewport_warnings) < 8:
                viewport_warnings.append(f"Material '{mat.name}' uses procedural {', '.join(proc)} (renders in Cycles, approximated in viewport).")
            dc = getattr(mat, "diffuse_color", None)
            if dc and len(dc) >= 3:
                color = [float(dc[0]), float(dc[1]), float(dc[2])]
                alpha = float(dc[3]) if len(dc) >= 4 else 1.0
            if mat.use_nodes and mat.node_tree:
                for n in mat.node_tree.nodes:
                    if n.type == 'BSDF_PRINCIPLED':
                        bc = n.inputs.get("Base Color")
                        if bc:
                            color = [float(bc.default_value[0]), float(bc.default_value[1]), float(bc.default_value[2])]
                            bc_tn = _trace_tex_node(bc)
                            if bc_tn:
                                tex_idx = intern_tex(bc_tn.image, srgb=True)
                                if tex_idx >= 0:
                                    color = [1.0, 1.0, 1.0]
                                    if bc.is_linked and bc.links[0].from_node.type == 'MIX' and bc.links[0].from_node.blend_type == 'MULTIPLY':
                                        rgba_b = [s for s in bc.links[0].from_node.inputs if s.type == 'RGBA' and s.name == 'B']
                                        if rgba_b and not rgba_b[0].is_linked:
                                            color = [float(rgba_b[0].default_value[0]), float(rgba_b[0].default_value[1]), float(rgba_b[0].default_value[2])]
                                    uv_scale = _trace_uv_scale(bc_tn)
                            vc_found = _trace_vertex_color_layer(bc)
                            if vc_found is not None:
                                vc_layer = vc_found
                                color = [1.0, 1.0, 1.0]
                        al = n.inputs.get("Alpha")
                        if al and not al.is_linked:
                            alpha = float(al.default_value)
                        rg = n.inputs.get("Roughness")
                        if rg:
                            rg_tn = _trace_tex_node(rg) if rg.is_linked else None
                            if rg_tn:
                                rough_idx = intern_tex(rg_tn.image, srgb=False)
                                rough = 1.0
                                if rg.links[0].from_node.type == 'MATH' and rg.links[0].from_node.operation == 'MULTIPLY':
                                    rough = float(rg.links[0].from_node.inputs[1].default_value)
                                if uv_scale == [1.0, 1.0]:
                                    uv_scale = _trace_uv_scale(rg_tn)
                            elif not rg.is_linked:
                                rough = float(rg.default_value)
                        mt = n.inputs.get("Metallic")
                        if mt:
                            mt_tn = _trace_tex_node(mt) if mt.is_linked else None
                            if mt_tn:
                                metal_idx = intern_tex(mt_tn.image, srgb=False)
                                metal = 1.0
                            elif not mt.is_linked:
                                metal = float(mt.default_value)
                        nm = n.inputs.get("Normal")
                        if nm and nm.is_linked and nm.links[0].from_node.type == 'NORMAL_MAP':
                            nm_node = nm.links[0].from_node
                            nm_tn = _trace_tex_node(nm)
                            if nm_tn:
                                norm_idx = intern_tex(nm_tn.image, srgb=False)
                                st = nm_node.inputs.get("Strength")
                                if st and not st.is_linked:
                                    norm_scale = float(st.default_value)
                                if uv_scale == [1.0, 1.0]:
                                    uv_scale = _trace_uv_scale(nm_tn)
                        em = n.inputs.get("Emission Color") or n.inputs.get("Emission")
                        if em:
                            emissive = [float(em.default_value[0]), float(em.default_value[1]), float(em.default_value[2])]
                        es = n.inputs.get("Emission Strength")
                        if es and not es.is_linked:
                            em_str = float(es.default_value)
                        break
        idx = len(materials)
        md = {
            "c": [round(x, 4) for x in color],
            "a": round(alpha, 3),
            "r": round(rough, 3),
            "m": round(metal, 3),
            "e": [round(x, 4) for x in emissive],
            "es": round(em_str, 3),
            "t": tex_idx,
        }
        if rough_idx >= 0: md["rt"] = rough_idx
        if metal_idx >= 0: md["mt"] = metal_idx
        if norm_idx >= 0:
            md["nt"] = norm_idx
            if abs(norm_scale - 1.0) > 1e-3:
                md["ns"] = round(norm_scale, 3)
        if uv_scale != [1.0, 1.0]:
            md["uvs"] = uv_scale
        if vc_layer is not None:
            md["vc"] = 1
            mat_vc_layer[idx] = vc_layer
        materials.append(md)
        mat_map[key] = idx
        return idx

    meta_meshes = []
    total_v = 0
    total_t = 0
    for o in objs:
        eo = o.evaluated_get(deps)
        try:
            me = eo.to_mesh(preserve_all_data_layers=True, depsgraph=deps)
        except Exception:
            continue
        if not me:
            continue
        try:
            nv = len(me.vertices)
            if nv == 0:
                continue
            me.calc_loop_triangles()
            nt = len(me.loop_triangles)
            if nt == 0:
                continue

            slot_mats = [intern_mat(m) for m in me.materials] if len(me.materials) > 0 else [intern_mat(None)]
            has_tex = any(
                materials[mi]["t"] >= 0
                or materials[mi].get("rt", -1) >= 0
                or materials[mi].get("mt", -1) >= 0
                or materials[mi].get("nt", -1) >= 0
                for mi in slot_mats
            )
            uv_layer = me.uv_layers.active if (has_tex and len(me.uv_layers) > 0) else None
            vc_names = [mat_vc_layer[mi] for mi in slot_mats if mi in mat_vc_layer]
            col_attr = None
            if vc_names and hasattr(me, "color_attributes") and len(me.color_attributes) > 0:
                for vn in vc_names:
                    if vn and vn in me.color_attributes:
                        col_attr = me.color_attributes[vn]
                        break
                if col_attr is None:
                    col_attr = me.color_attributes.active_color or me.color_attributes[0]

            pos = np.empty(nv * 3, dtype=np.float32)
            me.vertices.foreach_get("co", pos)

            # Determine flat vs smooth shading
            npoly = len(me.polygons)
            flat = False
            if npoly > 0:
                sm = np.empty(npoly, dtype=bool)
                me.polygons.foreach_get("use_smooth", sm)
                flat = not bool(sm.any())

            # Multi-material grouping (sort triangles by material_index when > 1 slot used)
            groups = None
            order = None
            if len(slot_mats) > 1:
                midx = np.empty(nt, dtype=np.int32)
                me.loop_triangles.foreach_get("material_index", midx)
                np.clip(midx, 0, len(slot_mats) - 1, out=midx)
                if midx.min() != midx.max():
                    order = np.argsort(midx, kind="stable")
                    midx_s = midx[order]
                    changes = np.flatnonzero(midx_s[1:] != midx_s[:-1]) + 1
                    starts = np.concatenate(([0], changes))
                    ends = np.concatenate((changes, [nt]))
                    groups = [[int(s * 3), int((e - s) * 3), int(midx_s[s])] for s, e in zip(starts, ends)]
                else:
                    slot_mats = [slot_mats[int(midx[0])]]

            need_non_indexed = uv_layer is not None or (col_attr is not None and col_attr.domain == 'CORNER')
            if need_non_indexed:
                loops = np.empty(nt * 3, dtype=np.uint32)
                me.loop_triangles.foreach_get("loops", loops)
                verts = np.empty(nt * 3, dtype=np.uint32)
                me.loop_triangles.foreach_get("vertices", verts)
                if order is not None:
                    loops = loops.reshape(nt, 3)[order].ravel()
                    verts = verts.reshape(nt, 3)[order].ravel()
                pos_exp = np.ascontiguousarray(pos.reshape(nv, 3)[verts], dtype=np.float32)
                pos_off = push_bytes(pos_exp.tobytes())
                entry = {
                    "n": o.name,
                    "nv": nt * 3,
                    "nt": nt,
                    "idx": False,
                    "flat": flat,
                    "po": pos_off,
                    "ms": slot_mats,
                    "mw": [round(float(x), 6) for row in eo.matrix_world for x in row],
                }
                if not flat:
                    nrm = np.empty(nv * 3, dtype=np.float32)
                    me.vertices.foreach_get("normal", nrm)
                    nrm_exp = np.ascontiguousarray(nrm.reshape(nv, 3)[verts], dtype=np.float32)
                    entry["no"] = push_bytes(nrm_exp.tobytes())
                if uv_layer is not None:
                    uv_all = np.empty(len(uv_layer.data) * 2, dtype=np.float32)
                    uv_layer.data.foreach_get("uv", uv_all)
                    uv_exp = np.ascontiguousarray(uv_all.reshape(-1, 2)[loops], dtype=np.float32)
                    entry["uo"] = push_bytes(uv_exp.tobytes())
                if col_attr is not None:
                    raw_c = np.empty(len(col_attr.data) * 4, dtype=np.float32)
                    col_attr.data.foreach_get("color", raw_c)
                    rgb = raw_c.reshape(-1, 4)[:, :3]
                    sel = loops if col_attr.domain == 'CORNER' else verts
                    col_exp = np.ascontiguousarray(rgb[sel], dtype=np.float32)
                    entry["co"] = push_bytes(col_exp.tobytes())
            else:
                verts = np.empty(nt * 3, dtype=np.uint32)
                me.loop_triangles.foreach_get("vertices", verts)
                if order is not None:
                    verts = np.ascontiguousarray(verts.reshape(nt, 3)[order].ravel(), dtype=np.uint32)
                pos_off = push_bytes(pos.tobytes())
                idx_off = push_bytes(verts.tobytes())
                entry = {
                    "n": o.name,
                    "nv": nv,
                    "nt": nt,
                    "idx": True,
                    "flat": flat,
                    "po": pos_off,
                    "io": idx_off,
                    "ms": slot_mats,
                    "mw": [round(float(x), 6) for row in eo.matrix_world for x in row],
                }
                if col_attr is not None and col_attr.domain == 'POINT':
                    raw_c = np.empty(len(col_attr.data) * 4, dtype=np.float32)
                    col_attr.data.foreach_get("color", raw_c)
                    rgb = np.ascontiguousarray(raw_c.reshape(-1, 4)[:, :3], dtype=np.float32)
                    entry["co"] = push_bytes(rgb.tobytes())
            if o.parent is not None:
                entry["p"] = _top_ancestor_name(o)
            if groups is not None:
                entry["g"] = groups
            meta_meshes.append(entry)
            total_v += nv
            total_t += nt
        finally:
            eo.to_mesh_clear()

    hdr = json.dumps({"meshes": meta_meshes, "materials": materials, "textures": textures}, separators=(",", ":")).encode("utf-8")
    hp = pad4(len(hdr))
    with open(out_path, "wb") as f:
        f.write(b"UBM1")
        f.write(struct.pack("<I", len(hdr) + hp))
        f.write(hdr)
        if hp:
            f.write(b"\x00" * hp)
        for c in chunks:
            f.write(c)
    sz = os.path.getsize(out_path)
    return round(time.time() - t0, 3), sz, len(meta_meshes), total_v, total_t, viewport_warnings

def save_blend(out_path="/work/out/scene.blend", compress=True):
    t0 = time.time()
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    if os.path.islink(out_path):
        os.remove(out_path)
    bpy.ops.wm.save_as_mainfile(filepath=out_path, compress=compress)
    sz = os.path.getsize(out_path) if os.path.exists(out_path) else 0
    return round(time.time() - t0, 2), sz

def export_glb():
    t0 = time.time()
    os.makedirs("/work/out", exist_ok=True)
    glb_path = "/work/out/scene.glb"
    if os.path.exists(glb_path):
        os.remove(glb_path)
    bpy.ops.export_scene.gltf(
        filepath=glb_path,
        export_format='GLB',
        export_animations=True,
        export_materials='EXPORT',
        export_image_format='JPEG',
        export_image_quality=82,
        export_cameras=True,
    )
    sz = os.path.getsize(glb_path) if os.path.exists(glb_path) else 0
    return round(time.time() - t0, 2), sz

def _prune_undo(keep_last=2):
    try:
        files = sorted(
            [f for f in os.listdir("/tmp/ub_undo") if f.startswith("step_") and f.endswith(".blend")],
            key=lambda s: int(s.split("_")[1].split(".")[0]),
        )
        for old in files[:-keep_last]:
            os.remove(os.path.join("/tmp/ub_undo", old))
    except Exception:
        pass

def _maybe_save_undo():
    # Skip slow undo checkpoints on very heavy scenes (>120k verts) and save uncompressed for speed
    tv = sum(len(m.vertices) for m in bpy.data.meshes)
    if tv > 120000:
        return
    ckpt = f"/tmp/ub_undo/step_{STATE['undo_idx']}.blend"
    bpy.ops.wm.save_as_mainfile(filepath=ckpt, compress=False)
    STATE["undo_idx"] += 1
    _prune_undo(keep_last=2)

@bpy.app.handlers.persistent
def _on_load_post_simplify(_dummy):
    """Non-destructively cap viewport Subsurf/Multires before open_mainfile triggers OpenSubdiv."""
    try:
        n_sub = sum(
            1 for o in bpy.data.objects
            for m in o.modifiers
            if m.type in ('SUBSURF', 'MULTIRES') and m.show_viewport and getattr(m, "levels", 0) > 0
        )
        n_verts = sum(len(m.vertices) for m in bpy.data.meshes)
        # Heavy asset bundles (e.g. Human Base Meshes: 347 Subsurf + 8 Multires) stall OpenSubdiv on 1 core
        if n_sub >= 12 or (n_sub > 0 and n_verts > 40000):
            for s in bpy.data.scenes:
                s.render.use_simplify = True
                s.render.simplify_subdivision = 0
                s.render.simplify_subdivision_render = max(s.render.simplify_subdivision_render, 2)
    except Exception:
        pass

if _on_load_post_simplify not in bpy.app.handlers.load_post:
    bpy.app.handlers.load_post.append(_on_load_post_simplify)

def handle(req):
    op = req.get("op")
    if op == "ping":
        return {"ok": True, "blender": bpy.app.version_string}
    if op == "inspect":
        return {"ok": True, "scene": get_scene_summary()}
    if op == "export_ubm":
        try:
            exp_s, sz, nm, tv, tt, vwarn = export_ubm(cached_textures=req.get("cached_textures"))
            out = {"ok": True, "export_s": exp_s, "ubm_bytes": sz, "mesh_count": nm, "verts": tv, "tris": tt, "scene": get_scene_summary(include_objects=req.get("include_objects", True))}
            if vwarn:
                out["viewport_warnings"] = vwarn
            return out
        except Exception:
            return {"ok": False, "error": traceback.format_exc()[-3000:]}
    if op == "export_glb":
        try:
            exp_s, sz = export_glb()
            return {"ok": True, "export_s": exp_s, "glb_bytes": sz, "scene": get_scene_summary(include_objects=False)}
        except Exception:
            return {"ok": False, "error": traceback.format_exc()[-3000:]}
    if op == "save_blend":
        try:
            if os.path.islink("/work/out/scene.blend") and not STATE.get("dirty_blend", False):
                sz = os.path.getsize("/work/out/scene.blend")
                return {"ok": True, "save_s": 0.0, "blend_bytes": sz}
            save_s, sz = save_blend("/work/out/scene.blend", compress=True)
            STATE["dirty_blend"] = False
            return {"ok": True, "save_s": save_s, "blend_bytes": sz}
        except Exception:
            return {"ok": False, "error": traceback.format_exc()[-3000:]}
    if op == "undo":
        if STATE["undo_idx"] > 0:
            STATE["undo_idx"] -= 1
            p = f"/tmp/ub_undo/step_{STATE['undo_idx']}.blend"
            if os.path.exists(p):
                bpy.ops.wm.open_mainfile(filepath=p)
                STATE["dirty_blend"] = True
                STATE["revision"] += 1
                exp_s, sz, nm, tv, tt, vwarn = export_ubm(cached_textures=req.get("cached_textures"))
                out = {"ok": True, "export_s": exp_s, "ubm_bytes": sz, "mesh_count": nm, "scene": get_scene_summary()}
                if vwarn:
                    out["viewport_warnings"] = vwarn
                return out
        return {"ok": False, "error": "Nothing to undo"}
    if op == "open_blend":
        fp = req.get("filepath", "")
        if not fp or not os.path.exists(fp):
            return {"ok": False, "error": f"File not found: {fp}"}
        t0 = time.time()
        try:
            STATE["scene_id"] = uuid.uuid4().hex[:8]
            STATE["revision"] += 1
            STATE["cuts"] = []
            STATE["hdri"] = None
            STATE["dirty_blend"] = False
            bpy.ops.wm.open_mainfile(filepath=fp, load_ui=False, use_scripts=False)
            # Symlink /work/out/scene.blend -> uploaded file to avoid duplicating large .blend in tmpfs
            os.makedirs("/work/out", exist_ok=True)
            out_blend = "/work/out/scene.blend"
            if os.path.lexists(out_blend):
                os.remove(out_blend)
            os.symlink(fp, out_blend)
            exec_s = round(time.time() - t0, 3)
            return {
                "ok": True,
                "exec_s": exec_s,
                "mesh_count": sum(1 for o in bpy.data.objects if o.type in ('MESH', 'CURVE', 'FONT', 'SURFACE', 'META')),
                "verts": sum(len(m.vertices) for m in bpy.data.meshes),
            }
        except Exception:
            return {"ok": False, "error": traceback.format_exc()[-3000:]}
    if op == "run_bpy":
        if req.get("undo", True):
            _maybe_save_undo()

        code = req.get("code", "")
        buf = io.StringIO()
        t0 = time.time()
        ns = {"bpy": bpy, "bmesh": bmesh, "math": math, "Vector": Vector, "Euler": Euler, "Matrix": Matrix, "np": np, "ub": ub, "os": os}
        ok = True
        err = ""
        try:
            with contextlib.redirect_stdout(buf):
                exec(compile(code, "<run_bpy>", "exec"), ns)
            STATE["dirty_blend"] = True
            STATE["revision"] += 1
        except Exception:
            ok = False
            err = traceback.format_exc()
        exec_s = round(time.time() - t0, 3)
        exp_s = 0.0
        ubm_bytes = 0
        glb_bytes = 0
        nm = 0
        vwarn = []
        if ok and req.get("export", True):
            fmt = req.get("format", "ubm")
            try:
                if fmt == "glb":
                    exp_s, glb_bytes = export_glb()
                else:
                    exp_s, ubm_bytes, nm, _, _, vwarn = export_ubm(cached_textures=req.get("cached_textures"))
            except Exception:
                ok = False
                err = (err + "\n" if err else "") + traceback.format_exc()
        res = {
            "ok": ok,
            "exec_s": exec_s,
            "export_s": exp_s,
            "ubm_bytes": ubm_bytes,
            "glb_bytes": glb_bytes,
            "mesh_count": nm,
            "stdout": buf.getvalue()[-4000:],
            "error": err[-3000:],
            "scene": get_scene_summary(),
        }
        if vwarn:
            res["viewport_warnings"] = vwarn
        return res
    return {"ok": False, "error": f"Unknown op: {op}"}

if os.path.exists(SOCK_PATH):
    os.unlink(SOCK_PATH)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(SOCK_PATH)
srv.listen(4)
with open("/tmp/unblender.ready", "w") as f:
    f.write(bpy.app.version_string)
print(f"[daemon] Listening on {SOCK_PATH} (Blender {bpy.app.version_string})", flush=True)

while True:
    conn, _ = srv.accept()
    try:
        chunks = []
        while True:
            data = conn.recv(65536)
            if not data:
                break
            chunks.append(data)
            if b"\n" in data:
                break
        raw = b"".join(chunks).decode("utf-8").strip()
        if raw:
            resp = handle(json.loads(raw))
        else:
            resp = {"ok": False, "error": "empty request"}
    except Exception:
        resp = {"ok": False, "error": traceback.format_exc()}
    try:
        conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
    finally:
        conn.close()
