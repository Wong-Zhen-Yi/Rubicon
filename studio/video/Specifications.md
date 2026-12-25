Feature	What it should do
Media library	Import videos, audio, and images; show thumbnails and file details
Timeline	Multiple video and audio tracks, drag and drop, zoom, and snapping
Clip editing	Trim, split, delete, duplicate, and reorder clips
Preview player	Play smoothly, scrub, and move frame by frame
Audio controls	Adjust volume, mute, fade in/out, and detach audio from video
Text and titles	Add text with font, size, color, position, and timing controls
Basic visual adjustments	Crop, resize, rotate, and adjust brightness, contrast, and saturation
Transitions	Cuts, fades, and cross dissolves
Project saving	Save, reopen, autosave, and recover after a crash
Undo and redo	Reliably reverse editing actions
Export	Export MP4 with resolution, frame rate, and quality options
Modern interface: Clean layout, clear icons, intuitive controls, and customizable panels.
Fast, responsive experience: Smooth timeline scrolling, dragging, trimming, and playback, with minimal lag.
Performance features: Background processing, thumbnail caching, and lower-resolution previews for large videos.
Basic backend framework: A simple, expandable foundation for saving projects, managing media, and handling export jobs.
MCP integration
The app should provide a Model Context Protocol (MCP) server so Codex can connect to the video editor and assist with editing through natural-language requests.
Expose project information, the media library, timeline tracks, clips, and current selection so Codex can understand the editing context.
Provide tools to import media, arrange and edit clips, adjust audio, add text and transitions, save projects, and start exports.
Route MCP actions through the same backend editing operations used by the interface, with changes visible in the editor and supported by undo and redo.
Run long tasks such as imports and exports in the background, with progress, status, cancellation, and clear error reporting, so the interface stays responsive.
Provide simple connection setup and connection status in the app, with access limited to authorized clients and approved projects or media locations.
Require explicit confirmation before destructive actions such as deleting source media or overwriting exported files.
