import bpy, bmesh, math, os, sys, json, time, io, socket, struct, contextlib, traceback
from mathutils import Vector, Euler, Matrix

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
    "cuts": [],
    "hdri": None,
    "undo_idx": 0,
}

def _all_descendants(obj):
    out = [obj]
    for c in obj.children:
        out.extend(_all_descendants(c))
    return out

def _get_custom_shapes():
    custom_shapes = set()
    for o in bpy.data.objects:
        if o.type == 'ARMATURE' and o.pose:
            for pb in o.pose.bones:
                if pb.custom_shape:
                    custom_shapes.add(pb.custom_shape)
    return custom_shapes

def _visible_meshes(objs, custom_shapes=None):
    # Filter out hidden / custom-bone-shape helper meshes (e.g. Mixamo glTF Icosphere)
    if custom_shapes is None:
        custom_shapes = _get_custom_shapes()
    out = []
    for o in objs:
        if o.type != 'MESH':
            continue
        if o in custom_shapes or o.hide_viewport or o.hide_render:
            continue
        if o.name.startswith("Icosphere") and o.parent is None:
            continue
        if len(o.data.vertices) == 0:
            continue
        out.append(o)
    return out

def _world_bbox(objs, depsgraph=None, custom_shapes=None):
    mins = Vector((1e9, 1e9, 1e9))
    maxs = Vector((-1e9, -1e9, -1e9))
    found = False
    if depsgraph is None:
        bpy.context.view_layer.update()
        depsgraph = bpy.context.evaluated_depsgraph_get()
    for o in _visible_meshes(objs, custom_shapes):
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
        STATE["cuts"] = []
        STATE["hdri"] = None

    def import_asset(self, asset_id, name=None, location=(0,0,0), rotation_deg=(0,0,0), target_height=None, scale=1.0):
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

        # Delete orphan bone-shape Icosphere meshes so they never pollute bounds or GLB export
        custom_shapes = set()
        for o in new_objs:
            if o.type == 'ARMATURE' and o.pose:
                for pb in o.pose.bones:
                    if pb.custom_shape:
                        custom_shapes.add(pb.custom_shape)
        for cs in list(custom_shapes):
            if cs in new_objs:
                new_objs.remove(cs)
                bpy.data.objects.remove(cs, do_unlink=True)

        new_set = set(new_objs)
        roots = [o for o in new_objs if o.parent not in new_set]

        wrapper = bpy.data.objects.new(name or asset_id, None)
        bpy.context.collection.objects.link(wrapper)
        for r in roots:
            r.parent = wrapper

        mins, maxs = _world_bbox(new_objs)
        h = max(1e-4, maxs.z - mins.z)
        s = (target_height / h) if target_height else scale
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
        armatures = [o.name for o in new_objs if o.type == 'ARMATURE']
        print(f"[ub.import_asset] {wrapper.name} ({asset_id}): size=({maxs2.x-mins2.x:.2f}, {maxs2.y-mins2.y:.2f}, {maxs2.z-mins2.z:.2f})m at {tuple(round(v,2) for v in location)}" + (f" armatures={armatures}" if armatures else ""))
        return wrapper

    def find_armature(self, name_or_wrapper):
        obj = bpy.data.objects.get(name_or_wrapper) if isinstance(name_or_wrapper, str) else name_or_wrapper
        if not obj:
            raise ValueError(f"Object not found: {name_or_wrapper}")
        for d in _all_descendants(obj):
            if d.type == 'ARMATURE':
                return d
        raise ValueError(f"No Armature found under {obj.name}")

    def list_bones(self, name_or_wrapper):
        return [b.name for b in self.find_armature(name_or_wrapper).pose.bones]

    def clear_animations(self, name_or_wrapper=None):
        if name_or_wrapper is None:
            for a in list(bpy.data.actions):
                bpy.data.actions.remove(a)
            for o in bpy.data.objects:
                if o.animation_data:
                    o.animation_data_clear()
        else:
            obj = bpy.data.objects.get(name_or_wrapper) if isinstance(name_or_wrapper, str) else name_or_wrapper
            for d in _all_descendants(obj):
                if d.animation_data:
                    d.animation_data_clear()

    def pose_bone(self, name_or_wrapper, bone_substr, rot_deg=(0,0,0), frame=None):
        arm = self.find_armature(name_or_wrapper)
        matches = sorted([pb for pb in arm.pose.bones if bone_substr.lower() in pb.name.lower()], key=lambda b: len(b.name))
        if not matches:
            raise ValueError(f"No bone matching '{bone_substr}'. Sample: {[b.name for b in arm.pose.bones][:15]}")
        pb = matches[0]
        pb.rotation_mode = 'XYZ'
        pb.rotation_euler = Euler(tuple(math.radians(a) for a in rot_deg), 'XYZ')
        if frame is not None:
            pb.keyframe_insert(data_path="rotation_euler", frame=frame)
        return pb.name

    def aim_bone(self, name_or_wrapper, bone_substr, world_dir, frame=None):
        """Aim a bone's local +Y axis along a world-space direction vector (x,y,z)."""
        arm = self.find_armature(name_or_wrapper)
        bpy.context.view_layer.update()
        matches = sorted([pb for pb in arm.pose.bones if bone_substr.lower() in pb.name.lower()], key=lambda b: len(b.name))
        if not matches:
            raise ValueError(f"No bone matching '{bone_substr}'")
        pb = matches[0]
        target_w = Vector(world_dir).normalized()
        arm_rot = arm.matrix_world.to_3x3().normalized()
        bone_rest_w = arm_rot @ pb.bone.matrix_local.to_3x3()
        if pb.parent:
            parent_pose_w = arm_rot @ pb.parent.matrix.to_3x3()
            parent_rest_w = arm_rot @ pb.parent.bone.matrix_local.to_3x3()
            cur_base_w = parent_pose_w @ parent_rest_w.inverted() @ bone_rest_w
        else:
            cur_base_w = bone_rest_w
        cur_y_w = (cur_base_w @ Vector((0, 1, 0))).normalized()
        delta_w = cur_y_w.rotation_difference(target_w).to_matrix()
        local_rot = (cur_base_w.inverted() @ delta_w @ cur_base_w).to_quaternion()
        pb.rotation_mode = 'QUATERNION'
        pb.rotation_quaternion = local_rot
        if frame is not None:
            pb.keyframe_insert(data_path="rotation_quaternion", frame=frame)
        bpy.context.view_layer.update()
        return pb.name

    def add_cut(self, name, location, target, lens_mm=35, start_frame=1, end_frame=48, subtitle=""):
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
            "subtitle": subtitle,
        })
        STATE["cuts"].sort(key=lambda c: c["start_frame"])
        return cam_obj

    def set_hdri(self, asset_id, exposure=1.0, bg_blur=0.04):
        STATE["hdri"] = {"id": asset_id, "exposure": float(exposure), "bg_blur": float(bg_blur)}

    def make_material(self, name, color=(0.8,0.8,0.8), rough=0.45, metal=0.0, emit_col=None, emit_str=0.0):
        m = bpy.data.materials.get(name) or bpy.data.materials.new(name)
        m.use_nodes = True
        bsdf = m.node_tree.nodes.get("Principled BSDF")
        bsdf.inputs["Base Color"].default_value = (*color, 1.0)
        bsdf.inputs["Roughness"].default_value = rough
        bsdf.inputs["Metallic"].default_value = metal
        if emit_col is not None and emit_str > 0:
            bsdf.inputs["Emission Color"].default_value = (*emit_col, 1.0)
            bsdf.inputs["Emission Strength"].default_value = emit_str
        return m

    def add_box(self, name, size, location, rotation_deg=(0,0,0), bevel=0.005, material=None):
        mesh = bpy.data.meshes.new(name)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
        if bevel > 0:
            bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=2, affect='EDGES', clamp_overlap=True)
        bm.to_mesh(mesh)
        bm.free()
        for p in mesh.polygons: p.use_smooth = True
        obj.location = Vector(location)
        obj.rotation_euler = tuple(math.radians(a) for a in rotation_deg)
        if material:
            obj.data.materials.append(material)
        return obj

ub = UnblenderHelpers()
ub.reset()

def get_scene_summary(include_objects=True):
    base = {
        "total_meshes": sum(1 for o in bpy.data.objects if o.type in ('MESH', 'CURVE', 'FONT', 'SURFACE', 'META') and not o.hide_viewport),
        "has_animations": len(bpy.data.actions) > 0,
        "cuts": STATE["cuts"],
        "hdri": STATE["hdri"],
        "frame_range": [bpy.context.scene.frame_start, bpy.context.scene.frame_end],
        "fps": bpy.context.scene.render.fps,
    }
    if not include_objects:
        return base
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    custom_shapes = _get_custom_shapes()
    top_objs = [o for o in bpy.data.objects if o.parent is None]
    items = []
    total_meshes = 0
    for o in top_objs:
        desc = _all_descendants(o)
        meshes = _visible_meshes(desc, custom_shapes)
        total_meshes += len(meshes)
        armatures = [d for d in desc if d.type == 'ARMATURE']
        entry = {"name": o.name, "type": o.type, "location": [round(v, 3) for v in o.location], "mesh_count": len(meshes)}
        if meshes:
            mn, mx = _world_bbox(meshes, depsgraph, custom_shapes)
            entry["bounds_min"] = [round(v, 3) for v in mn]
            entry["bounds_max"] = [round(v, 3) for v in mx]
            entry["size"] = [round(mx[k] - mn[k], 3) for k in range(3)]
        if armatures:
            entry["armature"] = armatures[0].name
            entry["bone_count"] = len(armatures[0].pose.bones)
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

def _find_base_color_image(mat):
    if not mat or not mat.use_nodes or not mat.node_tree:
        return None
    for n in mat.node_tree.nodes:
        if n.type == 'BSDF_PRINCIPLED':
            inp = n.inputs.get("Base Color")
            if inp and inp.is_linked:
                src = inp.links[0].from_node
                if src.type == 'TEX_IMAGE' and src.image:
                    return src.image
                if src.type in ('MIX', 'MIX_RGB'):
                    for si in src.inputs:
                        if si.is_linked and si.links[0].from_node.type == 'TEX_IMAGE' and si.links[0].from_node.image:
                            return si.links[0].from_node.image
    return None

def export_ubm(out_path="/work/out/scene.ubm"):
    """Fast binary mesh preview (UBM1) using C-backed NumPy foreach_get (~40x faster than io_scene_gltf2)."""
    t0 = time.time()
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    if os.path.exists(out_path):
        os.remove(out_path)

    bpy.context.view_layer.update()
    deps = bpy.context.evaluated_depsgraph_get()
    custom_shapes = _get_custom_shapes()
    geom_types = ('MESH', 'CURVE', 'FONT', 'SURFACE', 'META')

    objs = [
        o for o in bpy.context.scene.objects
        if o.type in geom_types and o not in custom_shapes and o.visible_get()
        and not (o.name.startswith("Icosphere") and o.parent is None)
    ]
    if not objs:
        # Fallback for asset-library .blend files where collections are hidden from active scene
        objs = [
            o for o in bpy.data.objects
            if o.type in geom_types and o not in custom_shapes and not o.hide_viewport
            and not (o.name.startswith("Icosphere") and o.parent is None)
        ]

    materials = []
    mat_map = {}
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

    def intern_tex(img):
        if img is None:
            return -1
        key = img.name
        if key in tex_map:
            return tex_map[key]
        raw, mime = _extract_image_bytes(img)
        if not raw or mime == "application/octet-stream":
            tex_map[key] = -1
            return -1
        idx = len(textures)
        off = push_bytes(raw)
        textures.append({"mime": mime, "off": off, "len": len(raw)})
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
        if mat:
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
                        al = n.inputs.get("Alpha")
                        if al and not al.is_linked:
                            alpha = float(al.default_value)
                        rg = n.inputs.get("Roughness")
                        if rg and not rg.is_linked:
                            rough = float(rg.default_value)
                        mt = n.inputs.get("Metallic")
                        if mt and not mt.is_linked:
                            metal = float(mt.default_value)
                        em = n.inputs.get("Emission Color") or n.inputs.get("Emission")
                        if em:
                            emissive = [float(em.default_value[0]), float(em.default_value[1]), float(em.default_value[2])]
                        es = n.inputs.get("Emission Strength")
                        if es and not es.is_linked:
                            em_str = float(es.default_value)
                        break
            tex_idx = intern_tex(_find_base_color_image(mat))
            if tex_idx >= 0:
                color = [1.0, 1.0, 1.0]
        idx = len(materials)
        materials.append({
            "c": [round(x, 4) for x in color],
            "a": round(alpha, 3),
            "r": round(rough, 3),
            "m": round(metal, 3),
            "e": [round(x, 4) for x in emissive],
            "es": round(em_str, 3),
            "t": tex_idx,
        })
        mat_map[key] = idx
        return idx

    meta_meshes = []
    total_v = 0
    total_t = 0
    for o in objs:
        eo = o.evaluated_get(deps)
        try:
            me = eo.to_mesh(preserve_all_data_layers=False, depsgraph=deps)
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
            has_tex = any(materials[mi]["t"] >= 0 for mi in slot_mats)
            uv_layer = me.uv_layers.active if (has_tex and len(me.uv_layers) > 0) else None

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

            if uv_layer is not None:
                # Non-indexed corner expansion only for textured meshes so UV seams stay crisp
                loops = np.empty(nt * 3, dtype=np.uint32)
                me.loop_triangles.foreach_get("loops", loops)
                verts = np.empty(nt * 3, dtype=np.uint32)
                me.loop_triangles.foreach_get("vertices", verts)
                if order is not None:
                    loops = loops.reshape(nt, 3)[order].ravel()
                    verts = verts.reshape(nt, 3)[order].ravel()
                uv_all = np.empty(len(uv_layer.data) * 2, dtype=np.float32)
                uv_layer.data.foreach_get("uv", uv_all)
                pos_exp = np.ascontiguousarray(pos.reshape(nv, 3)[verts], dtype=np.float32)
                uv_exp = np.ascontiguousarray(uv_all.reshape(-1, 2)[loops], dtype=np.float32)
                pos_off = push_bytes(pos_exp.tobytes())
                uv_off = push_bytes(uv_exp.tobytes())
                entry = {
                    "n": o.name,
                    "nv": nt * 3,
                    "nt": nt,
                    "idx": False,
                    "flat": flat,
                    "po": pos_off,
                    "uo": uv_off,
                    "ms": slot_mats,
                    "mw": [round(float(x), 6) for row in eo.matrix_world for x in row],
                }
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
    return round(time.time() - t0, 3), sz, len(meta_meshes), total_v, total_t

def save_blend(out_path="/work/out/scene.blend", compress=True):
    t0 = time.time()
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    if os.path.islink(out_path):
        os.remove(out_path)
    bpy.ops.wm.save_as_mainfile(filepath=out_path, compress=compress)
    sz = os.path.getsize(out_path) if os.path.exists(out_path) else 0
    return round(time.time() - t0, 2), sz

def export_glb(skip_blend_save=True):
    t0 = time.time()
    os.makedirs("/work/out", exist_ok=True)
    glb_path = "/work/out/scene.glb"
    if os.path.exists(glb_path):
        os.remove(glb_path)
    if not skip_blend_save:
        save_blend("/work/out/scene.blend", compress=True)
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
            exp_s, sz, nm, tv, tt = export_ubm()
            return {"ok": True, "export_s": exp_s, "ubm_bytes": sz, "mesh_count": nm, "verts": tv, "tris": tt, "scene": get_scene_summary(include_objects=req.get("include_objects", True))}
        except Exception:
            return {"ok": False, "error": traceback.format_exc()[-3000:]}
    if op == "export_glb":
        try:
            exp_s, sz = export_glb(skip_blend_save=True)
            return {"ok": True, "export_s": exp_s, "glb_bytes": sz, "scene": get_scene_summary()}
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
                exp_s, sz, nm, tv, tt = export_ubm()
                return {"ok": True, "export_s": exp_s, "ubm_bytes": sz, "mesh_count": nm, "scene": get_scene_summary()}
        return {"ok": False, "error": "Nothing to undo"}
    if op == "open_blend":
        fp = req.get("filepath", "")
        if not fp or not os.path.exists(fp):
            return {"ok": False, "error": f"File not found: {fp}"}
        t0 = time.time()
        try:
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
            if req.get("export", True) is False:
                return {
                    "ok": True,
                    "exec_s": exec_s,
                    "export_s": 0.0,
                    "ubm_bytes": 0,
                    "mesh_count": sum(1 for o in bpy.data.objects if o.type in ('MESH', 'CURVE', 'FONT', 'SURFACE', 'META')),
                    "verts": sum(len(m.vertices) for m in bpy.data.meshes),
                }
            exp_s, sz, nm, tv, tt = export_ubm()
            return {
                "ok": True,
                "exec_s": exec_s,
                "export_s": exp_s,
                "ubm_bytes": sz,
                "mesh_count": nm,
                "verts": tv,
                "tris": tt,
                "stdout": "",
                "error": "",
                "scene": get_scene_summary(),
            }
        except Exception:
            return {"ok": False, "error": traceback.format_exc()[-3000:], "scene": get_scene_summary()}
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
        except Exception:
            ok = False
            err = traceback.format_exc()
        exec_s = round(time.time() - t0, 3)
        exp_s = 0.0
        ubm_bytes = 0
        glb_bytes = 0
        nm = 0
        if ok and req.get("export", True):
            fmt = req.get("format", "ubm")
            try:
                if fmt == "glb":
                    exp_s, glb_bytes = export_glb(skip_blend_save=True)
                else:
                    exp_s, ubm_bytes, nm, _, _ = export_ubm()
            except Exception:
                ok = False
                err = (err + "\n" if err else "") + traceback.format_exc()
        return {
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
