# Photo Filter Application Monorepo

## Overview

This monorepo contains both the Ember.js frontend and the Express.js backend of the Photo Filter Application. It enables browsing, filtering, and exporting photos from your macOS Photos library.

## People tags

The [bulk index](rfcs/0010-durable-people-index.md) verifies the active export bytes on startup of a new lookup and can reuse a private disk generation. Set `PF_PEOPLE_DISK_CACHE=0` before starting the backend to keep the index in memory only. The [knowledge wiki](wiki/index.md) explains the checks and measurements.

Run `npm run evals:people-index` and `npm run evals:people-performance` with synthetic inputs. Separately, `npm run people:sync` **reads the local Photos library** and previews name changes for assets already in the exports. Read the [refresh procedure](docs/specs/people-refresh.md) before applying a reviewed preview. Published edits affect new bulk verifications. Existing Photo Select decisions and the legacy single-file API remain unchanged.

## Project Structure

- **backend/**: Express.js backend application.
- **frontend/**: Ember.js frontend application.
- **DEVELOPMENT_PLAN.md**: Roadmap and implementation details.
- **ISSUES.md**: Issues, debugging steps, and resolutions.
- **project-guidelines.md**: Collaboration and coding standards.
- **docs/API_ENDPOINTS.md**: Reference for all available API routes.

## Storage

[RFC 0009](rfcs/0009-apfs-album-exports.md) proposes how independently editable album exports can share storage on APFS. It covers album preparation, Export All, and Top-N.

Copy `.env.example` to `.env` in the repo root to configure storage paths and ports for your
machine:

- `PF_LOCAL_ROOT` (default: `/Users/Shared/photo-filter-local`)
- `PF_MEDIA_ROOT` may be used instead of `PF_LOCAL_ROOT` if you already have that env var in your shell profile (the backend treats them the same).
- `PF_EXPORT_ROOT` (default: `<PF_LOCAL_ROOT>/exports`)
- `PF_ALLOW_ICLOUD_PATH` (default: `0`, disallows iCloud locations unless set to `1`)

The backend validates these directories on startup. If they do not exist or are not writable the
server exits with a clear error. Choose a path outside iCloud Drive
(`~/Library/Mobile Documents/com~apple~CloudDocs`) to avoid sync thrash.

## Local (non-synced) setup

Follow these steps to get a fresh checkout building album previews locally:

1. **Install prerequisites** (macOS/Homebrew example):

   ```bash
   brew install python@3.11 exiftool ffmpeg imagemagick libheif
   export PATH="$(brew --prefix python@3.11)/bin:$PATH"
   ```

2. **Verify tooling** — a quick sanity check before starting the app:

   ```bash
   node -v && python3.11 -V && exiftool -ver && ffmpeg -version
   ```

3. **Avoid spaces in media paths.** If your Photos library or export root lives on a volume with
   spaces in its name (e.g., `/Volumes/16TB SSD`), create a symlink without spaces and point the
   environment variable at it:

   ```bash
   ln -s "/Volumes/16TB SSD" /Volumes/16TB_SSD
   export PF_LOCAL_ROOT=/Volumes/16TB_SSD/photo-filter-local
   ```

4. **Start all processes together.** `npm run dev` (alias for `npm run super-dev`) launches the
   Express backend, Ember frontend, and the album-prep worker in one command so the album status
   endpoint reports progress immediately.

## Features

- **Album Navigation**: Browse albums via a left-side navigation column.
- **Photo Display**: View photos in selected albums with various sort options.
- **Faceted Person-Based Filtering**:  
  Under the currently active album, see a list of all recognized people.
  - **Single Person Filter**: Click one person’s name to display only photos with that individual.
  - **Multiple People Filter**: Select additional names to narrow photos down to those containing _all_ the chosen individuals, enabling powerful faceted search.
  - **Sorting**: Sort photos by various attributes (e.g., aesthetic scores).
  - **Photo Selection**: Select multiple photos; selections persist across sorting changes.
  - **Export Functionality**: Export selected photos to a directory.
  - **Top‑N Exports by Score**: Automatically copy the top N photos for several aesthetic metrics and the currently selected people via `POST /api/albums/:albumUUID/export-top-n`.
    Each person folder contains an `_all` directory with all unique photos merged from the individual score folders, and the album itself keeps an `_all` directory aggregating every unique photo across all people.

## Data Synchronization and Freshness

- The backend checks for changes in the Photos library.
- Cache invalidation ensures up-to-date album and photo data.

## Performance and Optimization

- JSON:API compliance for seamless Ember Data integration.
- Plans to implement lazy loading and indexing for improved performance.

## API Documentation

See [docs/API_ENDPOINTS.md](docs/API_ENDPOINTS.md) for a list of all REST
endpoints, including the filename lookup API introduced in this release.

## UI/UX

- Nested routes (`{{outlet}}`) for clarity.
- Future enhancements include more intuitive multi-person selection interfaces and better export feedback.

## Post-Photo-Filter Export Workflow: Preparing Photos for Video Editing

Once you have exported a directory of photos from the Photo Filter application, you may want to prepare them for video editing in Final Cut Pro X (FCPX) or another professional non-linear editor. The following steps outline how to normalize image orientation, generate a consistent file list, determine dimensions, and create a ProRes video file that preserves aspect ratios for all images.

**Prerequisites:**

- [ImageMagick](https://imagemagick.org/index.php)
- [FFmpeg](https://ffmpeg.org/) and its associated tools (e.g., \`ffprobe\`)
- A directory of \`.jpg\` images exported from the Photo Filter app

### 1. Ensure All Images Have the Correct Orientation

Use ImageMagick to apply rotation metadata directly to the pixel data. This ensures that downstream tools see the images correctly oriented:

\`\`\`bash
brew install imagemagick
mogrify -auto-orient \*.jpg
\`\`\`

### 2. Generate a File List for ffmpeg

First, list all \`.jpg\` images in the current directory:

\`\`\`bash
ls -1 \*.jpg > file_list.txt
\`\`\`

Then convert that listing into a format ffmpeg can parse:

\`\`\`bash
awk '{print "file \x27" $0 "\x27"}' file_list.txt > formatted_list.txt
\`\`\`

### 3. Determine the Dimensions of the First Image

Check the width and height of one of your images using ffprobe. Replace \`DSCF8482.jpg\` with an actual image filename from your directory:

\`\`\`bash
ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 DSCF8482.jpg
\`\`\`

Suppose this returns \`6240,4160\`. These will be your reference dimensions.

### 4. Convert Images to a Video with Preserved Aspect Ratios

Use ffmpeg to generate a ProRes \`.mov\` file. Scale and pad each image to fit the chosen dimensions (e.g., \`6240x4160\`) without distortion. Replace \`6240\` and \`4160\` with the values obtained above:

\`\`\`bash
ffmpeg -f concat -safe 0 -i formatted_list.txt \
-vf "scale='min(iw\*4160/ih,6240)':4160,setsar=1,pad=6240:4160:(6240-iw)/2:(4160-ih)/2" \
-framerate 16 -c:v prores -pix_fmt yuv422p output_preserved_aspect.mov
\`\`\`

**What This Does:**

- **Scale:** Adjusts each image so that it fits within the 6240x4160 frame, preserving its aspect ratio.
- **Pad:** Centers the scaled image by adding black bars if needed.
- **ProRes Encoding:** Outputs a high-quality \`.mov\` file suitable for editing in Final Cut Pro or other professional NLEs.
- **Framerate:** Sets the video to 16 frames per second, which you can adjust as desired.

### Additional Tips

- **Adjust the Frame Rate:**  
  Change \`-framerate 16\` to your desired frame rate (e.g., \`-framerate 24\`).

- **Change the Output Codec:**  
  Prefer a different codec (e.g., H.264 for smaller file sizes)? Replace \`-c:v prores -pix_fmt yuv422p\` with \`-c:v libx264 -crf 18\`.

- **Further Refinements:**
  If you have specific creative requirements (e.g., adding transitions, stabilizing footage, or applying filters), you can incorporate those steps into your ffmpeg pipeline or perform them later in your video editing software.

- **Automate with `create-video.sh`:** Run `sh scripts/create-video.sh [-b COLOR] [-r FPS] [-s] [dir]` to generate a padded ProRes video. The `-b` option lets you choose a background color (use `transparent` for alpha padding). `-r` sets the input/output frame rate (defaults to 16 fps). Use `-s` to skip the mogrify orientation step when reusing pre-oriented files.

## Installation and Setup

1. **Clone the Repository**:

   ```bash
   git clone https://github.com/yourusername/photo-filter.git
   cd photo-filter

   2.	Backend Setup:
   ```

cd backend
npm install
npm run setup
npm run dev

    3.	Frontend Setup:

Open a new terminal window:

cd frontend/photo-filter-frontend
npm install
npm run start

    4.	Access the Application:

Visit http://localhost:4200.

Contributing
• Use clear and descriptive commit messages.
• Track issues in ISSUES.md.
• Follow guidelines in project-guidelines.md.

Testing
• Backend: Use Jest for tests (npm run test in backend/).
• Frontend: Use Ember CLI testing (npm run test in frontend/).

License

This project is licensed under the MIT License.

### 2025‑06‑16 — UTC filename upgrade

> **Breaking change:** After clearing `backend/data/albums`, all newly exported
> images will have a UTC timestamp prefix (see `docs/FILE‑NAMING.md`).
> Old caches can safely be deleted; no user‑visible paths changed.
