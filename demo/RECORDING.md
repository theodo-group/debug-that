# Recording the README GIF

A 10-second loop: the agent on the left, the editor on the right, on `demo/app.ts` (an order whose total is wrong because `shipping` arrives as a string). The value has to show in the first seconds: start mid-action.

## Before

- `dbg install`, then open `demo/` in VS Code with **Follow agent** on. Large font in both panes (18 px), editor on `app.ts`, Run and Debug view open.
- Terminal and editor side by side, about 1600×900 in total. Hide the dock and the notifications.
- Have the prompt typed, not sent: `use dbg to find why the total is wrong`

## Shots

| Seconds | Agent terminal | Editor |
| --- | --- | --- |
| 0–2 | The prompt is sent; `dbg launch --brk bun app.ts` | The debug session opens by itself |
| 2–5 | `dbg break app.ts:18 && dbg continue` | The red dot appears; the editor stops on line 18, variables shown |
| 5–8 | The agent's next `continue` stops on your breakpoint | You click a breakpoint on line 38, where the total is printed |
| 8–10 | One line: "shipping is a string: `+` concatenates" | The paused line still shows |

`demo/CLAUDE.md` holds the agent's instructions for a recording. Record more than you need and cut the waits.

## To a GIF under 5 MB

```bash
# Trim, speed up the waits in an editor first, then:
ffmpeg -i capture.mov -vf "fps=10,scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" -loop 0 docs/demo.gif
ls -lh docs/demo.gif
```

Over 5 MB: lower `fps` to 8, the width to 900, or cut a second.
