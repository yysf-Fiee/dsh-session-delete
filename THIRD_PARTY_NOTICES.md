# Third-party notices

`@local/session-delete` is MIT-licensed (see `LICENSE`). It reimplements the
interface conventions of DeepSeek Harness and borrows small, attributed pieces
from the following MIT-licensed sources. No third-party runtime dependency is
required.

## DeepSeek Harness (@deepseek-ai/dsh-*, MIT)

- 16px `trash-outline` glyph geometry (menu, sidebar, empty state, panel icons),
  `warning-outline`, `check-circle-outline`, `close-outline`, and the
  `unarchive-outline`/`ellipsis-outline` motifs are copied from
  `dsh-client-ui-primitives/src/client/icons/artwork.ts` so the plugin matches
  the native icon language.
- Modal, Button, Toast and Menu dimensions, focus-trap semantics, and token
  names follow the native `Modal.tsx/.module.css`, `Button.tsx/.module.css`,
  `Toast.tsx/.module.css`, `Menu.tsx/.module.css`, `useModalLayer.ts`, and
  `sidebar.panellist`/`main` slot conventions.
- The design also follows the published `dsh-doc` plugin guidance (copy
  markup/CSS/behavior into the plugin prefix; do not import the native Client
  packages).

## Community plugins (MIT)

The following MIT-licensed community plugins were studied and partially adapted
(the code in this package is an independent implementation; only small
patterns/sequences were reused):

- **jessonzzz/dsh-session-delete** — Copyright (c) 2026 zhongsj. Recycle-bin
  batch layout (`batch.json` + staging/commit), live-session teardown order
  (cancel → idle → scope dispose → handle close → registry detach), and
  session-list refresh patterns.
- **sorbte/dsh-session-archive-delete** — Copyright (c) 2026 start. Exact
  `ctx.connection.fetch.register` route pattern, NDJSON batch results, and the
  fail-closed activity gate.
- **shaoxia386/dsh-plugin-session-delete-complete** — Copyright (c) 2026
  shaoxia386. "Stop first, abort the whole delete if any session cannot be
  stopped" policy.
- **Kook543/dsh-session-trash** — Copyright (c) 2026 Kook543. Native-styled
  Modal/Button/Tooltip replication notes and current-session handling.
- **caticat/dsh-session-delete** — Copyright (c) 2026 caticat. Reference for
  schedule cleanup, fail-closed attachment policy, and i18n fallbacks.

The original copyright and permission notices above apply to the portions
adapted. Full MIT texts are available in each upstream repository.

## Artwork

`icon.svg` is original artwork for this plugin, inspired by the color and
gradient conventions of the official DSH plugin icons
(`#67C7FE → #3F77D8` blue family). It contains no third-party brand marks.
