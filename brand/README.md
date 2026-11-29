# Aitta brand kit

The symbol is an *aitta*, the Finnish farm storehouse, drawn as five rows of logs that form an A. In the wordmark, that symbol is the capital A of "Aitta", and "itta" is Schibsted Grotesk 900 cut by the same five log rows.

## Which file to use

| You need | Use |
|----------|-----|
| Logo on a light background | `svg/aitta-wordmark.svg` |
| Logo on a dark background | `svg/aitta-wordmark-dark-bg.svg` |
| Logo with the tagline ("Private sync for your notes.") | `svg/aitta-lockup-tagline.svg` or `-dark-bg.svg` |
| Logo in one color (print, stamps, single-color places) | `svg/aitta-wordmark-black.svg`, `-white.svg` or `-punamulta.svg` |
| Small square spaces (icons, avatars, buttons) | `svg/aitta-symbol.svg` (or `-dark-bg`, `-black`, `-white`) |
| Avatar, favicon, app tile with its own background | `svg/aitta-app-icon.svg` |
| Somewhere that does not take SVG | the matching file in `png/` |
| Link preview card (GitHub social preview, 1280x640) | `png/aitta-social-preview.png` or `-dark.png` |

PNG sizes:

- Symbols: 32 to 1024 px square (`-32` ... `-1024`). The square includes a small margin around the mark.
- App icon: 32 (favicon), 180 (Apple touch icon), 192, 512, 1024.
- Wordmarks and tagline lockups: named by height (`-h48` ... `-h384`). The width follows from the height.

The tagline is set in Schibsted Grotesk Medium, sized so it is exactly as wide as the wordmark, one log row below it.

All PNGs except the app icon and the social preview have transparent backgrounds.

## Colors

| Name | Hex | Where |
|------|-----|-------|
| Punamulta (red ochre) | `#8E3B2E` | Symbol on light backgrounds |
| Punamulta light | `#D9826E` | Symbol on dark backgrounds |
| Tar | `#2B2420` | Wordmark text on light backgrounds |
| Trim white | `#F4EFE6` | Wordmark text on dark backgrounds, app icon symbol |

Punamulta is the traditional red paint of Finnish farm buildings.

These colors are for the logo, the README and the store listing. Inside Obsidian, the plugin uses the theme's colors, and the ribbon icon (`src/icon.ts`) is drawn in `currentColor`.

## Rules

- Keep the wordmark at least 24 px tall. Below that, use the symbol alone.
- Leave clear space around the logo of at least the height of one log row (about 1/7 of the logo height).
- Do not recolor the symbol and the text with other colors, stretch, rotate, outline or add effects.
- Write the name "Aitta", always with a double t.

*Last updated: 2026-11-29*
