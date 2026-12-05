# Banner

`banner.html` is the source of `docs/public/banner.png`, the README header and the
repository's social preview (1280x640). Render it at 2x with Chrome:

```bash
cd scripts/demo/banner
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
  --allow-file-access-from-files --force-device-scale-factor=2 --window-size=1280,640 \
  --screenshot=banner.png "file://$PWD/banner.html"
```
