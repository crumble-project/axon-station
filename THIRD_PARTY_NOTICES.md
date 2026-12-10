# Third-party notices

## Crumble

Station adapts the workspace, desktop, guest image, and Axon job integration from Crumble (`bot`).
The inspected reference is commit `9777eca04bf9eaa54cbeadbb56e7ba1db902a427`.
Crumble is licensed under AGPL-3.0-only; the license text is in `LICENSE`.
Station retains that license. Dependencies and bundled tools retain their own licenses.

## Hermes Agent computer use

`src/desktop/computer-use.ts` derives from Crumble's port of Hermes Agent's `tools/computer_use/schema.py`.
The upstream repository is https://github.com/NousResearch/hermes-agent.

```text
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Axon and guest tools

Both Dockerfiles build Axon from https://github.com/cheetahbyte/axon at commit
`bb4dde9ad66d8be9dc6f8e26252fd1827d3f00d5`, the inspected source reference.
The reference checkout has no root license file. Confirm redistribution permission before distributing images.
This notice does not grant a license to Axon.

The guest image retains Crumble's pinned Bun, uv, GitHub CLI, Node.js, and cua-driver versions and checksums.
Debian packages retain their copyright and license records under `/usr/share/doc`.
The guest desktop assets are copied from Crumble; wallpaper provenance needs confirmation before redistribution.
Installed JavaScript dependencies retain their package license files in `node_modules`.
