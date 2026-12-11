# app-uploader

GitHub Action that builds the images in `skramda.yaml` and uploads a new version to skramda.dev. Uploading prepares a version; deployment is selected separately in the skramda.dev dashboard.

Add a project token as the `SKRAMDA_TOKEN` GitHub Actions secret, then add `skramda.yaml`, the Dockerfile(s), and `.github/workflows/deploy.yml` to the project repository:

```yaml
name: Upload project
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      commit_sha:
        description: Commit SHA to re-upload an expired version
        required: false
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
        with:
          ref: ${{ inputs.commit_sha || github.sha }}
      - uses: skramda-development/app-uploader@v2
        with:
          skramda_token: ${{ secrets.SKRAMDA_TOKEN }}
```

The action requires Docker Buildx on the runner. GitHub runs the compiled `dist/index.js`; `src/index.ts` contains the source. It creates a version through the skramda.dev API, builds and pushes the images with Docker Bake, then completes the upload. A failed build is reported to the version so its reason appears in the dashboard. The registry must be available.

To re-upload an expired version, re-run its GitHub workflow within 30 days. For older versions, run the workflow manually and enter the original commit SHA in `commit_sha`. The action identifies the commit from the checked-out source.

For action development, run `npm ci`, `npm run check`, and `npm run build`. Commit the generated `dist/` files with source changes.

Optional inputs: `api_url` (defaults to `https://skramda.dev/api/deploy/v1`), `config_path` (defaults to `skramda.yaml`), and `debug` (`false` by default). You can use `{{VARIABLE}}` in the manifest and pass that variable to the action step through `env`; missing variables fail the upload. The action exposes `upload_id`, `images` (JSON array), and `deployable` as step outputs.
