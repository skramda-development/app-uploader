# app-uploader

GitHub Action that builds the images in `skramda.yaml` and uploads a new version to skramda.dev. Uploading prepares a version; deployment is selected separately in the skramda.dev dashboard.

Add a project token as the `SKRAMDA_TOKEN` GitHub Actions secret, then add `skramda.yaml`, the Dockerfile(s), and `.github/workflows/deploy.yml` to the project repository:

```yaml
name: Upload project
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: skramda-upload
  cancel-in-progress: true
jobs:
  upload:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: skramda-development/app-uploader@v1
        with:
          skramda_token: ${{ secrets.SKRAMDA_TOKEN }}
```

The action requires Docker Buildx and `curl` on the runner. GitHub runs the compiled `dist/index.js`; `src/index.ts` contains the source. It calls the skramda.dev API to create a version, builds and uploads the images, then marks the version ready. When the registry is unavailable, it uploads a compressed image archive to older servers.

For action development, run `npm ci`, `npm run check`, and `npm run build`. Commit the generated `dist/` files with source changes.

Optional inputs: `api_url` (defaults to `https://skramda.dev/api/deploy/v1`), `config_path` (defaults to `skramda.yaml`), and `debug` (`false` by default). You can use `{{VARIABLE}}` in the manifest and pass that variable to the action step through `env`; missing variables fail the upload. The action exposes `upload_id`, `images` (JSON array), and `deployable` as step outputs.
