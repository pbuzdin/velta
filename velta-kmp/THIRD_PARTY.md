# Third-party material in Velta KMP

Velta KMP is GPLv3, same as the rest of this repository. This file lists
third-party work that is bundled or incorporated, and the licence it carries.
Code reused from deltachat-android or ArcaneChat Android (both GPLv3)
belongs here too: keep the upstream copyright header, and record the
upstream path next to the entry.

## Golos Text

- Copyright 2019 The Golos Text Project Authors (https://github.com/googlefonts/golos-text)
- Licence: SIL Open Font License 1.1 (https://scripts.sil.org/OFL)
- Upstream: https://github.com/google/fonts/tree/main/ofl/golostext

Only the capital “K” glyph, instanced at ExtraBold (wght 800), is used. It
was converted to a path in `art/velta-kmp-icon-badge.svg` (the optional
KMP “K badge” launcher icon). The font file itself is not shipped.

## Bouncy Castle

- Copyright The Legion of the Bouncy Castle
- Licence: MIT (https://www.bouncycastle.org/licence.html)
- Artifact: `org.bouncycastle:bcprov-jdk18on` on `jvmCommon`
- Used only for Argon2id in the Android app-lock PIN wrap (`PinWrap`).
  AES-GCM stays on `javax.crypto`. Not registered as a JCA provider.

## Biticon QR icon

- Copyright (c) bitcoindesign and Bitcoin Icons contributors (https://github.com/bitcoindesign/bitcoin-icons)
- Licence: MIT
- Source: svgrepo.com/show/470531/qr-code.svg (Biticon Outlined Icons)
- Used in `app/js/icons.js` (`QR_GLYPH` shared by `qr` and `invite`), pre-scaled coordinates.

MIT license text:

```
Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
