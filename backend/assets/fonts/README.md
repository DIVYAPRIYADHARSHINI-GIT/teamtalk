# Fonts for the PDF export

| File | What it is |
| --- | --- |
| `NotoSans-Regular.ttf` | Noto Sans Regular (TrueType) |
| `NotoSans-Bold.ttf` | Noto Sans Bold (TrueType) |
| `OFL.txt` | SIL Open Font License 1.1, the licence both fonts are distributed under |

Copyright 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic).
The files are unmodified.

They are used by `src/services/export.ts` to draw the channel history PDF. The fonts built into PDF
(Helvetica and friends) only cover Western European characters, so names such as "Elena Петрова" or the
rupee sign would not print.

What these fonts can draw (checked on 30 Nov 2026 by asking the font files, see `tests/unit.test.ts`):

- Latin, Greek, Cyrillic and the rupee sign: yes.
- Hindi (Devanagari): yes. One sample sentence was drawn in both weights and checked by eye only.
- Tamil and emoji: no. Each run of such characters is replaced by the mark "�" in the PDF.
  The CSV export keeps every character unchanged.
