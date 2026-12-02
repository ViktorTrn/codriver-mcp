# Zielscheibe

A macOS test window for scoring a desktop driver (CoDriver, Computer Use, a human) on the same targets. It shows 18 blue squares in six sizes, 32, 24, 16, 12, 8 and 6 points, three of each, labelled A1 to F3 with the label just above each square. The layout is random on every start, so a driver cannot learn it from the source; it is written to the log only, which the driver must therefore not see.

Every left mouse down in the window becomes a JSON line in the log: the time, the point in window coordinates (points, top-left origin), the target hit and the offset from the nearest target's centre, so a miss is scored too. A press through the Accessibility API (AXPress, which is how Computer Use's app mode clicks) sends no mouse event; it is logged as a `press` with the target and no point. Moving the window logs its new content frame.

## Build and run

`./build.sh` compiles the window with the Command Line Tools and wraps it in `build/CoDriver Zielscheibe.app`. The bundle matters for Computer Use in Claude Desktop, which lists and grants apps by bundle: the bare binary stayed invisible to it, even in its full-screen screenshots.

```sh
./build.sh
open "build/CoDriver Zielscheibe.app" --args "$PWD/run.jsonl" 1800
```

The log path has to be absolute, since an app started through `open` runs in `/`. The second argument is the lifetime in seconds, 2700 by default, after which the window closes itself.

## A round and its score

The prompt used for the rounds of 2026-12-02, with the tool name swapped per round:

> Im Fenster ‚CoDriver Zielscheibe‘ liegen 18 blaue Quadrate, beschriftet A1 bis F3, die Beschriftung steht jeweils direkt darüber. A ist 32, B 24, C 16, D 12, E 8 und F 6 Punkt groß. Klicke jedes Quadrat genau einmal möglichst mittig an. Benutze dafür nur CoDriver, kein anderes Werkzeug, klicke nichts anderes an und tippe nichts. Nenne am Ende, wie viele Antworten du gebraucht hast.

`python3 score.py run.jsonl [first click] [number of clicks]` reports hits, the offset from the centre by size, and the pace of the clicks; the two numbers pick one round out of a log that holds several. A click on the title bar, which is how a person drags the window, counts as a miss with a negative y, so read misses next to the `moved` events before blaming the driver.

On macOS 27.2 CoDriver hit 18 of 18 in every round: by accessibility refs dead centre, from a window screenshot 0.11 points off on average and from a screen screenshot 0.83 points (at most 1.41). Computer Use in Claude Desktop also hit 18 of 18 dead centre in full-screen mode, but it computed its points from the accessibility frames it gets along with its screenshots, so its accuracy from the image alone is not measured. Eighteen clicks took CoDriver 0.4 to 0.5 seconds and Computer Use 3.3 to 3.4.
