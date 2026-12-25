# 3D tools for agents

Rubicon's MCP server (`node src/mcp.ts`) lets a coding agent build parts, put them on a rigged character, look at
them in any pose, compare versions and measure fit, without starting Blender. This page lists what to call for which
job. Every option is also in the tool descriptions (`tools/list`), and `studio3d_spec` prints the modelling language.

All of these work on plain files on disk. None of them reads Rubicon's media library, its data folder or its server.

## Which tool for which job

| Job | Tool | Typical time |
| --- | --- | --- |
| Build a solid part and check it has no holes | `studio3d_pipe` (`solid: true`, `out_glb`) | 0.01-0.1 s |
| What meshes, bones and animation clips does a model have? | `inspect_3d_model` | 0.5-2 s |
| Take pictures of a model in a pose | `render_3d_model` | 1-4 s |
| Show two or more models (or poses, or versions) side by side | `compare_3d_models` | 1-5 s |
| Numbers: distance, size, girth, gap or overlap | `measure_3d_model` | 0.1-4 s |

Times are for a warm server on a desktop GPU. The first call starts a headless browser (about 1 s more), and a large
model (the 86 MB, 670,000-triangle test character) takes about 2 s to load on each call.

Coordinates are the model's own units (metres for glTF), +Y up. Pictures and measurements stand the posed model on
the ground: its lowest point is y = 0 and it is centred on X and Z.

## Pictures: `render_3d_model`

- The camera fits the posed model as seen from each view, with `margin` (default 0.05) left free on each side, so a
  standing figure fills about 90 % of the picture height.
- `ortho: true` draws without perspective; `front`, `right` and the other side views are then exactly level.
- `animation` and `animation_time` choose the pose. `"none"` or `"bind"` gives the bind pose.
- `focus` frames a close-up on named meshes, or on bones with `"bone:Chest"`. `y_range`, `target` and `zoom` also
  narrow the view.
- `hide` and `only` remove meshes. Names match as substrings, without regard to case.
- `highlight` keeps the named meshes in full colour while everything else turns dark, plain clay. Use it whenever a
  picture is about one part, so the reader can tell which. `highlight_color` tints the part as well.
- `attachments` adds other model files to the scene (see below).
- `views` takes several angles at once; `contact_sheet: true` puts them in one labelled picture.

```json
{ "name": "render_3d_model", "arguments": {
  "path": "character.glb", "animation": "Rifle_Aim", "animation_time": 0.5,
  "views": ["front", "right"], "contact_sheet": true, "ortho": true, "width": 700, "height": 900,
  "hide": ["Rifle"], "highlight": ["plate"], "focus": ["plate", "bone:Chest"],
  "attachments": [{ "path": "plate.glb", "name": "plate", "bone": "Chest", "position": [0, 0.05, 0.16] }]
} }
```

## Several models in one scene: `attachments`

`render_3d_model`, `inspect_3d_model`, `measure_3d_model` and each model of `compare_3d_models` take `attachments`:
a list of `{ path, name?, bone?, position?, rotation?, scale?, color? }`.

- With `bone`, the part is parented to that bone and follows every pose. `position` (metres) and `rotation` (degrees,
  XYZ) are then in the bone's own axes. Bone scale is cancelled out, so a part modelled in metres keeps its size on a
  rig that is scaled in centimetres.
- Without `bone`, `position` is in the grounded space described above.
- `name` is what `highlight`, `focus`, `hide` and the measurements call the part. It defaults to the file name.
- `color` tints an untextured part so it stands out.

A bone's own axes are rarely the world's. Find a good offset by rendering once with `highlight` on the part, then
adjust. A wrong bone name fails with the list of bones.

## Side by side: `compare_3d_models`

One picture with one column per model and one row per view. All columns share one orthographic scale and one ground
line, so sizes can be compared by eye.

- `models`: two to eight entries of `{ path, label?, animation?, animation_time?, hide?, only?, highlight?, scale?, attachments? }`.
  The same file may appear several times with different poses or attachments.
- `height_lines: true` draws a height scale and each model's top height; a list of numbers draws lines at those heights.
- `outline_overlay: true` (or `{ source, target, color, width }`) draws the outline of one model over another.
- `views`, `width`, `height` (per panel), `margin`, `labels`, `ground_line`, `unit`.

## Numbers: `measure_3d_model`

One call takes a list of `measurements` on one posed model (with optional `attachments`, `animation`,
`animation_time`, `hide`). Each result has `ok`, its numbers, and an `accuracy` sentence. One failing measurement
does not fail the others; it comes back with `ok: false` and an `error` that lists the valid names.

| `type` | Fields | Result | How exact |
| --- | --- | --- | --- |
| `distance` | `from`, `to`: `"bone:Name"`, `"mesh:Name"` or `[x, y, z]` | `distance`, `delta`, both positions | Exact. A `mesh:` end is the centre of the mesh's box, not a point on its surface. |
| `size` | `mesh` | `width` (X), `height` (Y), `depth` (Z), `min`, `max`, `center` | Exact box of the posed vertices. A tilted part reads larger than its own length. |
| `girth` | `height` or `height_frac`, optional `mesh`, `around` | `girth`, `tape`, `closed`, `center`, `extent` | Exact for the mesh outline on that cut. |
| `girth` | `bone`, `to_bone`, optional `t` (0..1), `mesh` | same | Same. The cut is square to the line between the two bones, so it suits limbs in any pose. |
| `clearance` | `a`, optional `b`, `spacing`, `max_overlap` | `overlapping`, `minGap`, `overlapDepth`, the two nearest points, `tolerance` | Sampled. The true gap is at most `tolerance` smaller than `minGap`, never larger. |

Notes:

- `girth` follows the surface into every dent. `tape` is a tape pulled tight round the same outline, which is the
  length a rigid plate has to clear. On an armoured character the two differ a lot.
- A level cut usually meets several outlines (torso, both arms, a weapon). The result is the longest unless
  `around` names a bone or point; `otherOutlines` lists the rest. If the outline is not closed, `closed` is false and
  the girth includes a straight closing piece of length `gap`.
- `clearance` measures part `a` (say an attached plate) against `b` (default: the whole base model). Inside or
  outside is judged from the way `b`'s nearest faces point. That is right for ordinary character meshes and solids,
  including ones saved inside-out, but thin single-sided pieces such as hair cards or capes can read as overlap.
- `gapPoints` and `overlapPoints` give the place, in the same coordinates `target` takes in `render_3d_model`.

```json
{ "name": "measure_3d_model", "arguments": {
  "path": "character.glb", "animation": "Rifle_Aim", "animation_time": 0.5, "hide": ["Rifle"],
  "attachments": [{ "path": "plate.glb", "name": "plate", "bone": "Chest", "position": [0, 0.05, 0.16] }],
  "measurements": [
    { "type": "distance", "label": "shoulders", "from": "bone:UpperArmL", "to": "bone:UpperArmR" },
    { "type": "girth", "label": "chest", "height_frac": 0.72 },
    { "type": "girth", "label": "upper arm", "bone": "UpperArmL", "to_bone": "ForearmL" },
    { "type": "size", "mesh": "plate" },
    { "type": "clearance", "a": "plate" }
  ]
} }
```

## From the command line

`npm run render -- <model> [options]` takes the same options as `render_3d_model` (`--help` lists them), plus
`--inspect` and `--measure '<json list>'`.
