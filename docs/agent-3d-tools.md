# 3D tools for agents

Rubicon's MCP server (`node src/mcp-start.js`) lets a coding agent build parts, put them on a rigged character, look at
them in any pose, compare versions and measure fit, without starting Blender. This page lists what to call for which
job. Every option is also in the tool descriptions (`tools/list`), and `studio3d_spec` prints the modelling language.

All of these work on plain files on disk. None of them reads Rubicon's media library, its data folder or its server.

## Which tool for which job

| Job | Tool | Typical time |
| --- | --- | --- |
| Build a solid part and check it has no holes | `studio3d_pipe` (`solid: true`, `out_glb`) | 0.01-0.1 s |
| Build many parts, only the changed ones again | `studio3d_build_parts` | about 1 s for 70 parts, 0.2 s when nothing changed |
| What meshes, bones and animation clips does a model have? | `inspect_3d_model` | 0.5-2 s |
| Take pictures of a model in a pose | `render_3d_model` | 1-4 s |
| Show two or more models (or poses, or versions) side by side | `compare_3d_models` | 1-5 s |
| Compare a model's outline with a drawing or photo | `compare_3d_to_drawing` | 1-4 s |
| Numbers: distance, size, girth, gap or overlap | `measure_3d_model` | 0.1-4 s |
| Bend a flat plate so it follows the body | `fit_3d_plate` | 2-8 s with preview |
| Make a plate that wraps an arm or leg | `wrap_3d_plate` | 1-5 s with preview, 10 s on a large character |
| Give a model joints and moving clips, or edit its clips | `rig_3d_model` | 0.1 s |

Times are for a warm server on a desktop GPU. The first call starts a headless browser (about 1 s more), and a large
model (the 86 MB, 670,000-triangle test character) takes about 2 s to load on each call.

Coordinates are the model's own units (metres for glTF), +Y up. Pictures and measurements stand the posed model on
the ground: its lowest point is y = 0 and it is centred on X and Z.

Rendering, inspecting, measuring, comparing and fitting also take a Bob script (`.pipe`) as the model: it is built
first, into a temporary file. (`rig_3d_model` needs a `.glb`.)
`inspect_3d_model` then adds `build`, with solids that are not closed and Bob's messages.

## Many parts: `studio3d_build_parts`

One `.pipe` script per part, one call for all of them. Each part becomes `<out_dir>/<name>.glb`.

```json
{ "name": "studio3d_build_parts", "arguments": {
  "folder": "armour/parts", "out_dir": "armour/build", "combined": "armour/armour.glb"
} }
```

- `folder` takes every `.pipe` file in it. Names that start with `_` are shared files, not parts; put them before every
  script with `prepend` (looked up in `folder`; on the command line in the current folder). `parts` gives scripts one by one, instead or as well.
- A part is built again only when its script, a shared file, a picture it uses, its settings or Bob itself changed.
  `force: true` builds all, `only: ["shin*"]` some.
- Several parts are built at once, each in its own process with its own limits: `seconds` (60) and `memory_mb` (2048).
  A part over its limit is stopped and reported by name, and the others still finish. How many run at once follows
  the free memory.
- A part that fails keeps its last good file, marked `outdated`. `combined` then says which parts are missing or old,
  also those left out by `only`.
- A `.glb` that this tool didn't make is never written over, unless `force: true`.
- Parts must be closed solids unless `solid: false`. The answer lists only parts that failed, are not closed or have a
  message; `full: true` lists all.

The same from the command line: `npm run studio3d -- parts <folder> --out <dir>`.

**When a build is slow or a part has holes.** Faces that nearly touch, a hair apart, are the usual cause. Bob closes
gaps that are only rounding, and says so: "faces that almost touch", with the part and the place. Move the named
faces clearly apart or make them meet exactly. `NOT CLOSED near (x, y, z)` gives the spot when it could not.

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
- `map_view` shows one texture map alone, without light, with the values stored in the file: `base_color`, `ao`
  (baked shadow/occlusion), `roughness`, `metallic`, `normal`, `emissive` or `vertex_color`. Use it when a dark patch
  might be baked in rather than lit. Meshes without that map are dark blue, and the result lists them.
- `backfaces: true` paints every triangle seen from behind magenta and returns `backfacePercent` per view. More than
  0 means flipped faces, a hole, or an inside showing through a thinned part. It works alone or with `map_view`.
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

- The answer leaves out name lists longer than 30 (`namesLeftOut` says how long they are); `names: true` or
  `inspect_3d_model` gives them.

`render_3d_turntable` plays a clip while the model turns. `animation_time` holds that moment still instead, and
`animation: "none"` holds the bind pose.

## Several models in one scene: `attachments`

`render_3d_model`, `inspect_3d_model`, `measure_3d_model`, `compare_3d_to_drawing` and each model of `compare_3d_models` take `attachments`:
a list of `{ path, name?, bone?, position?, rotation?, scale?, color? }`.

- With `bone`, the part is parented to that bone and follows every pose. `position` (metres) and `rotation` (degrees,
  XYZ) are then in the bone's own axes. Bone scale is cancelled out, so a part modelled in metres keeps its size on a
  rig that is scaled in centimetres.
- Without `bone`, `position` is in the grounded space described above.
- `name` is what `highlight`, `focus`, `hide` and the measurements call the part. It defaults to the file name.
- `color` tints an untextured part so it stands out.

A bone's own axes are rarely the world's. Find a good offset by rendering once with `highlight` on the part, then
adjust. A wrong bone name fails with the nearest bone names.

## Side by side: `compare_3d_models`

One picture with one column per model and one row per view. All columns share one orthographic scale and one ground
line, so sizes can be compared by eye.

- `models`: two to eight entries of `{ path, label?, animation?, animation_time?, hide?, only?, highlight?, scale?, attachments? }`.
  The same file may appear several times with different poses or attachments.
- `height_lines: true` draws a height scale and each model's top height; a list of numbers draws lines at those heights.
- `outline_overlay: true` (or `{ source, target, color, width }`) draws the outline of one model over another.
- `views`, `width`, `height` (per panel), `margin`, `labels`, `ground_line`, `unit`.

## A model against a drawing: `compare_3d_to_drawing`

For concept art, a sketch or a photo (PNG, JPEG, WebP). The posed model is drawn without perspective from `view`, the
figure is taken out of the picture, and both are scaled to the same height. The image shows both as solid black
outlines, then both on top of each other: grey is shared, blue is only the model, orange is only the drawing. The
numbered lines are the entries of `differences`; plus means the model is wider there.

```json
{ "name": "compare_3d_to_drawing", "arguments": {
  "path": "character.glb", "drawing": "concept.jpg", "view": "front",
  "animation": "Idle", "animation_time": 0, "hide": ["Rifle"],
  "crop": { "left": 170, "top": 220, "width": 350, "height": 700 },
  "erase": [[[442, 548], [520, 560], [520, 800], [466, 730]]],
  "show_picture": true
} }
```

**Getting the figure out.** Transparency decides when the picture has any. Otherwise the background is the area that
can be reached from the border and has the border's colour, which may change evenly across the picture. Then:

1. Call once with `show_picture: true`. It adds the picture with the outline that was found and a ruler in its pixels.
2. `crop` to the figure when the picture shows more than one.
3. `erase` what is not part of the body (weapon, text, a line under the feet) with polygons read off that ruler.
   `add` marks parts that were lost, such as a white sleeve on white paper.
4. `tolerance` (default 24 of 255): raise it when background is left over, lower it when the figure has bites.

All coordinates are pixels of the whole upright picture, also with `crop`; `normalized: true` takes fractions instead.
`mirror` flips the drawing. `pieces: "all"` keeps separate shapes. `holes: "fill"` (default) fills closed-in gaps,
such as the one between arm and body, in both shapes; `"keep"` leaves them open in both.

**Read `warnings` first.** `drawing.reliable` is false when the figure touches the picture's edge, covers nearly
nothing or nearly everything, has a border of several colours, is very small, or when other big shapes were left out.
A warning also says when the shapes share less than half, or when the mirrored drawing fits better.

**The numbers.**

- `overlap` is the shared area divided by the area either shape covers. 1 is the same outline.
- `differences` lists the largest differences of the outermost edge, on the `left` and `right` side of the *picture*
  (a figure seen from the front has its own left on the right). `percent` is of the figure's height, `metres` is on
  the model. `at` is the height of the largest difference; between `from` and `to` it is at least half as large.
  Heights count from the lowest point, as a `fraction` and in `metres`. Steps lower than about 1 % of the height and
  differences below `min_difference` (default 0.01) are left out.
- `shift` is how far the drawing was moved sideways, from having the middles of both shapes on one line to where they
  share the most area. `align: "center"` skips that move.
- `profile: 20` adds both widths at 20 heights. `...WidthPercent` is from edge to edge, `...SolidPercent` only what is
  filled, which shows a narrower waist behind hanging arms.

Limits: heights are always made equal, so a drawing with a crest, a raised weapon or cut-off feet is scaled wrongly
until that is erased or cropped, or hidden on the model. A drawing with perspective or another pose differs for that
reason alone. Only outlines are compared, never what lies inside them. "Metres" are the model's own units.

## Numbers: `measure_3d_model`

One call takes a list of `measurements` on one posed model (with optional `attachments`, `animation`,
`animation_time`, `hide`). Each result has `ok`, its numbers, and an `accuracy` sentence. One failing measurement
does not fail the others; it comes back with `ok: false` and an `error` with the nearest valid names. The answer gives
the number of `meshes`; `names: true` adds every mesh and group name.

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
- `clearance` measures part `a` (say an attached plate) against `b` (default: the whole base model). A point counts as
  inside when it lies behind `b`'s nearest faces and most directions from it meet `b` from within. Meshes saved
  inside-out are allowed for. Where the body is an open single-sided sheet (a cape, hair cards) "inside" has no clear
  meaning, so look at a picture as well.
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

## Joints and clips: `rig_3d_model`

**Use Blender for rigging and animating.** It is the recommended tool for skeletons, weights, movement and textures on
moving parts. Rubicon is for viewing, comparing and measuring what comes out of it, in any clip and at any moment, and
for a quick simple rig on a part built here. Export from Blender as glTF 2.0 (`.glb`) with animations on. Names, bones,
blended weights, all clips, image textures and Draco compression are read; each clip is chosen by its Blender name.

`rig_3d_model` writes a skeleton and keyframed clips into a `.glb`, or edits the clips a `.glb` already has. `npm run rig` does the
same from the command line. The result is an ordinary skinned `.glb` that other programs read too. With only `path`
the tool lists the joints, parts and clips a file has and writes nothing.

```json
{ "name": "rig_3d_model", "arguments": {
  "path": "lamp.glb", "output_path": "lamp-moving.glb", "up": "z",
  "joints": [
    { "name": "shoulder", "position": [0, 0, 0.05] },
    { "name": "elbow", "parent": "shoulder", "position": [0, 0, 0.5] }
  ],
  "bind": [
    { "parts": "upper", "bone": "elbow" },
    { "parts": "sleeve", "bones": ["shoulder", "elbow"], "blend": 0.14 },
    { "parts": "*", "bone": "shoulder" }
  ],
  "clips": [
    { "name": "wave", "ease": "smooth", "tracks": { "elbow": { "rotation": [[0, 0,0,0], [1, 0,85,0], [2, 0,0,0]] } } }
  ]
} }
```

- **Axes.** `up: "z"` takes every position, rotation and move in the coordinates of the Bob script. The default `"y"`
  takes them as stored in the `.glb`. Neither is shifted to the ground, unlike the numbers of `measure_3d_model`. A
  joint outside the model gets a warning, which usually means the axes are wrong. `"part:Name"` puts a joint in the
  middle of a part.
- **Rigid parts** follow one joint (`bone`). **Flexible parts** bend between several (`bones`). For a chain of joints
  the change happens across each joint, over a zone `blend` wide. For joints that are not a chain, such as two hips,
  it goes by how near each bone is (`by: "distance"`). A flexible part needs rings along its length; the tool warns
  when no point lies in the soft zone.
- Every part must be bound. End with `{ "parts": "*", "bone": "…" }` for the rest. The first entry that fits a part
  counts, and an exact name beats a pattern.
- **Clips** count from the rest pose: degrees round x, then y, then z, moves in model units, sizes as a factor. 0 to
  360 is one full turn. `ease` is `"linear"`, `"smooth"` (slows into and out of each key) or `"step"`.
- **Editing.** A clip with a name the file has is replaced. `mode: "merge"` changes only the tracks given.
  `read_clips` returns a clip as keyframes ready to edit, `remove_clips` takes one out, and `replace_rig` drops the
  whole skeleton and builds the new one.
- Compressed files (Draco, meshopt) can hold rigid parts only.

Look at the result with `render_3d_model` or `compare_3d_models` (`animation`, `animation_time`), as a loop with
`render_3d_turntable`, and check with `measure_3d_model` that parts don't run into each other.

**Patterns on moving parts.** Bob lays patterns, photos and wear along the scene's axes, so they slide over a part
that turns. Give the material `space=part` (`space: "part"` in a `.r3d.json`) and they stay on the part, also through
Bob's `bend(...)`. In a `.glb` such a part keeps its pattern in Rubicon's previews while joints move it. Photos
(`texture=`) and landscape, window and water patterns appear in Bob's own renders only, and other programs show the
pattern's mean colour. A Bob from before `space=part` is reported instead of drawing it wrong.

## Fitting a plate to a body: `fit_3d_plate`

Model the plate flat as a closed solid, place it roughly in front of the body with `bone` / `position` / `rotation`
(the same meaning as in `attachments`), and call the tool. It writes a new `.glb` in the plate's own space, so the
same settings attach it afterwards; the result's `attachment` field is ready to paste into a render.

```json
{ "name": "fit_3d_plate", "arguments": {
  "path": "character.glb", "plate": "thigh-flat.glb", "output_path": "thigh-fit.glb",
  "bone": "ThighL", "position": [0, 0.25, 0.1], "animation": "Idle", "hide": ["Rifle"], "offset": 0.004
} }
```

How it works: the body under the plate is read as a height map along `outward`, one smooth surface is fitted to it
and lifted until nothing of the body lies in front of the plate and the closest point is `offset` away. The plate is
then bent onto that surface, keeping its thickness and its length along the bend. Only vertices move and long edges
are split on both sides, so a watertight plate stays watertight.

- `curve: "quadratic"` (default) is one even bend each way and is never wavy. Because it is so even, it stands off
  the body wherever the body dips; `stats.standOff` says by how much.
- `curve: "smooth"` follows the body closer. With a small `smooth` value it picks up folds and looks wavy; the
  `quality` text warns when that is likely.
- Read `quality`. It says "NOT GOOD" when the plate does not clear the body, folds into itself or lost its
  watertightness, and look at the preview.

Limits: it is one sheet seen from one direction, so it suits plates that wrap up to about 60 degrees. For a shin
guard, a bracer or a full sleeve use `wrap_3d_plate`. UVs, textures and vertex colours are not carried over. The result
has more triangles than the flat plate (roughly 6,000-17,000; raise `max_edge` for fewer). It fits one pose: check the others with
`compare_3d_models` and `measure_3d_model`.

## A plate round a limb: `wrap_3d_plate`

Makes the plate from the body alone: no flat plate is needed. It suits hard-edged armour. Every facet is exactly flat,
the thickness is the same everywhere, and the smallest gap to the body is the one you ask for.

```json
{ "name": "wrap_3d_plate", "arguments": {
  "path": "character.glb", "output_path": "shin-l.glb", "bone": "ShinL", "animation": "Idle",
  "facing": "front", "arc": 200, "facets": 8, "rows": 3, "gap": 0.006, "thickness": 0.004
} }
```

- **Which limb.** `bone` starts the centre line and its child bone ends it (`to_bone` for another). Only the surface
  those bones move counts, so the other leg or a hand beside the hip doesn't get in the way. For a model without
  bones give `from` and `to`, two points in the grounded scene; then every surface that runs round that line counts, or
  with `reach` whatever is nearer than that.
- **How much of it.** `start` and `end` are fractions of that line. `arc` is the angle round the limb, 360 for a closed
  sleeve, or `[from, to]` counted from `facing`. `limb.arcDirections` in the answer shows where the ends point.
- **Facets.** `facets` counts them round the whole limb, `rows` along it. `facet_angles` and `row_at` place each edge
  yourself, for instance to have a sharp ridge down the shin: `"facet_angles": [-40, 40, 100, 180, -100]`.
- **Own outline.** Call once without `outline` and read `size`: the ranges `along`, `side` and `out` in the plate's own
  space, and in `directions` which way they point. Then give the outline in those numbers, as `[[side, along], ...]`,
  or as a list of `{ view, points, cut }` for shapes seen from the front, the side or the end. `cut: true` makes a
  notch or a hole. The cuts are straight through the whole plate.
- **Changing it by hand.** The answer's `script` is the Bob script of the plate. Add holes, bevels or a material there and
  build it with `studio3d_pipe`; the tool won't write over a script you changed. `attachment` stays valid.
- Read `quality`, as with `fit_3d_plate`. "NOT GOOD" here usually means that a neighbouring part of the model is in
  the way; the place is given.

How it works: for every facet direction the lowest chain of straight lines over the body is calculated exactly, one
piece per row. Inner and outer face are that same shell moved out by `gap` and by `gap` plus `thickness`, each plane
along its own normal.

Limits: facets run along the limb, so a plate that must follow a strong curve, like a bent finger, needs one plate per
bone. The plate is rigid; check other poses with `measure_3d_model`. Where the limb is hollow the plate stands off
(`standOff` says how far). It needs a Bob with `loft(...)` and says so when the installed one is too old.

## From the command line

`npm run render -- <model> [options]` takes the same options as `render_3d_model` (`--help` lists them), plus
`--inspect` and `--measure '<json list>'` (`--names` adds the mesh names). `--turntable --animation-time <s>` turns a
frozen moment. `--drawing <picture>` compares with a drawing; `--options '<json>'` takes the other settings of
`compare_3d_to_drawing` by their names above, except `attachments`:

```sh
npm run render -- character.glb --drawing concept.jpg --views front --animation Idle --options '{"mirror":true,"show_picture":true}' -o out.png
```
