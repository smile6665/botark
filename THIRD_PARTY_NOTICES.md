# Third-Party Notices

BotArk bundles or depends on the following third-party open-source software.
Each component remains under its own license.

---

## Bloub (`@meowsora/bloub-react`, `@meowsora/bloub-core`)

- **Project:** [meowsora/bloub](https://github.com/meowsora/bloub)
- **Used for:** Animated agent avatars in Collaboration Rooms, the Live Runs
  overview, and the Decision Inbox (`src/renderer/src/avatars/`). The WebGL 2
  player renders focal avatars; the WebGL-free `createEngine()` animation engine
  renders low-fps/static SVG frames for dense lists and fallbacks.
- **License:** MIT

```text
MIT License

Copyright (c) 2026 Jérémy Perret
Copyright (c) 2026 MeowSora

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

Bloub's plush material adapts the fiber, lighting, and touch models from
`MeowSora/bloub-plush` and `MeowSora/bloub` (MIT).
