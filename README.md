# skramda-uploader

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
          token: ${{ secrets.SKRAMDA_TOKEN }}
```

The action requires Docker Buildx, `jq`, `curl`, and `bash` on the runner. Its upload script is included in this repository, so a tagged version runs the same script until the project changes its action reference. The `token` input is passed only as an environment variable to the upload step.
