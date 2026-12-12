# Erase Review

**Open it:** <https://bbsanti.github.io/erase-review/>

Check the quality of erased frames. Pick a folder of **original** frames and a folder of **erased** frames, then flip
between the two versions of each frame. For each frame you can:

- give it a verdict (OK, needs fix or unsure)
- write a comment
- draw on it, to show exactly what is wrong

Everything runs in your browser. No image is uploaded anywhere.

## Getting started

1. Click **Original frames folder…** and choose the folder with the untouched frames.
2. Click **Erased frames folder…** and choose the folder with the erased versions.
3. Optionally, choose a **Masks folder** to see the outline of the erased area. White in the mask = erased.
4. Click **Start reviewing**.

Frames are paired by their path inside each folder: `erased/<sub>/<name>` goes with `original/<sub>/<name>`. The
extension may differ, so `.png` and `.jpg` still pair. If you picked the folders at different levels, frames are paired
by file name instead, wherever a name is unique. Subfolders whose names start with `_` or `.` are skipped.

## Keys

| Key | Action |
|---|---|
| ← / → | previous / next frame (or click a frame in the list) |
| Space | flip between original and erased |
| V | cycle the view: erased → original → side by side → difference |
| D | difference view on / off: how much each pixel changed (**Amount**), or where the erased frame got darker (blue) / brighter (red). A good erase lights up only the logo area. The status bar shows the % of pixels changed, the % identical, and the overall brightness shift. |
| [ / ] | halve / double the difference gain (also a slider), to make small changes visible |
| M | show the mask outline (green) |
| F | fit the frame to the window. Tick **Keep zoom** to stay on the same spot while you step through frames. |
| Mouse wheel | zoom at the cursor |
| Right-drag | pan |
| 1 / 2 / 3 / 0 | verdict: OK / needs fix / unsure / none |
| P B O A T | draw tool: pen, box, ellipse, arrow, text label |
| X | delete the drawing you click |
| H | make the left button pan |
| Ctrl+Z / Ctrl+Y | undo / redo drawings (per frame) |
| Esc | leave the comment box. Shortcuts are off while you type a comment. |

The list on the left can show a single subfolder, or only the frames that are not reviewed, have feedback, need a fix,
are unsure or are OK. In the list, ✗ = needs fix, ? = unsure, ✓ = OK and ✎ = has a comment or drawing.

A **red status bar** means the erased file has changed since you wrote its feedback, for example after a re-delivery.

## Where the feedback goes

- **Chrome or Edge:** the feedback is written into `<erased folder>/_feedback`. The browser asks once for permission to
  edit that folder. If you say no, use **Save feedback to a folder…** to pick another folder.
- **Other browsers (Firefox, Safari):** these can't write to folders. The feedback is kept in the browser; click
  **Download feedback (.zip)** to get the files.

Either way, a copy is kept in the browser, so reloading the page loses nothing. Earlier feedback in
`<erased>/_feedback/feedback.json` is loaded when you start, and **Import a feedback.json…** merges one from elsewhere.

The feedback folder (or zip) contains:

- **`FEEDBACK.md`** is the readable summary, with needs-fix frames first. For each frame it gives the verdict, the
  comment and every drawing, in frame pixels (for example "red box around x 40-140, y 500-590").
- **`feedback.json`** holds everything, including every pen point in frame-pixel coordinates. It also records the md5
  of the erased file that was reviewed.
- **`annotated/<sub>/<name>.jpg`** shows ORIGINAL | ERASED side by side at full resolution, with the drawings on both
  halves and the verdict and comment in the header.
- **`annotated/<sub>/<name>_zoom.jpg`** is the same view, cropped around the drawings and enlarged.

Clearing a frame's verdict, comment and drawings removes its entry and its images.

The layout matches the desktop version of this tool (`erase_review.py`), so either one can carry on a review the other
started.
