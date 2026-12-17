# unblender

Run headless Blender 4.3 (`bpy`) in your browser via [unoci](https://unoci.dev) and [unkernel](https://github.com/pithings/unkernel), with a Three.js WebGL2 viewport and [WebMCP](https://github.com/webmachinelearning/webmcp) support.

Live demo: [unblender.unoci.dev](https://unblender.unoci.dev)

> Not affiliated with, endorsed by, or sponsored by the Blender Foundation. For the official Blender release, visit https://www.blender.org/.

## WebMCP

Exposes 6 tools on `document.modelContext` (`inspect`, `search_assets`, `import_asset`, `run_bpy`, `snapshot_view`, `undo`) backed by a resident Blender 4.3 process and Poly Haven CC0 models/HDRIs.

**`chrome-devtools` CLI:**

```bash
npx -y -p chrome-devtools-mcp chrome-devtools start --categoryExperimentalWebmcp --chromeArg=--enable-features=WebMCP
```

**`chrome-devtools-mcp` MCP server:**

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": [
        "-y",
        "chrome-devtools-mcp@latest",
        "--categoryExperimentalWebmcp",
        "--chromeArg=--enable-features=WebMCP"
      ]
    }
  }
}
```

## License

GPL-3.0-or-later ([LICENSE](./LICENSE)). See [public/licenses.txt](./public/licenses.txt) for third-party notices and source links.
