# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- The picker's drop zone shows the resolution of the screen ("Monitor
  resolution: 2560 × 1440"), so a background at least that large can be
  picked.
- **Copy Background** button next to the paste icon in the picker. It puts the
  current background image on the clipboard as PNG, so it can be pasted into
  other applications. The button is greyed out while no background is set.
- **Open Folder** button in the dialog footer. It opens ComfyUI's
  `input/backgrounds` folder in the file manager of the machine that runs the
  server (new `POST /workflow_background/open_folder` route).
- The picker dialog can be dragged by the grip at its top. Its position is
  remembered between openings and kept inside the visible screen area.

### Changed

- The paste and copy buttons in the drop zone only appear while the mouse
  hovers over the zone (on touch screens they stay visible), keeping the
  picker calmer.
- The opacity slider uses a neutral grey accent instead of the theme's
  blue/green colour. The monitor resolution line is smaller, and the Close
  button is wider.
- The active Cover/Fit button and the selected position mark use the same
  blue as the Close button.
- The dialog is wider (420 px) and the controls stretch to its full width.
- More breathing room between the drop zone and the Opacity row, and below the
  Fit buttons.
- The Close button now uses the primary blue style; Clear Background keeps its
  red destructive style.
- Clear and Copy share the same enabled state, so both follow the background
  that is actually active.

## [0.1.0]

### Added

- Per-workflow canvas background, stored in the workflow's
  `extra.canvasBackgroundImage` data. Only the file name is saved, the image is
  not embedded in the workflow JSON.
- Picker dialog from the canvas right-click menu, with file browser, drag &
  drop and clipboard paste input. Uploads go to ComfyUI's `input/backgrounds`.
- Opacity, Cover/Contain fit and a 3x3 position grid, applied live.
- Backgrounds restore automatically when switching between saved workflows.
- Replaced or cleared uploads are removed after a grace period; the file is
  kept when the workflow still references it (for example after an undo).
- Unit tests for the config helpers (`npm test`).
