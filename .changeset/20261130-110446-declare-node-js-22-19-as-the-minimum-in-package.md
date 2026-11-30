---
type: fixed
bump: patch
---

Declare Node.js 22.19 as the minimum in package.json, README and CONTRIBUTING. The declared 22.5 never worked: the extension needs node:sqlite without a flag (Node.js 22.13 or newer), and Pi 1.6 itself needs 22.19.
