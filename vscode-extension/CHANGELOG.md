# Changelog

## 0.2.2

- The extension is now published by Theodo, as `theodo.debug-that-ide` (the Marketplace does not give a name to a second publisher; 0.2.1 was not published). `dbg install` (debug-that CLI 0.14.1 or later) installs it and removes the one published as `thomas-walter-theodo.debug-that`, which gets no more updates.

## 0.2.0

- **Follow agent**: a window open on a project joins by itself the debug session an agent starts there. A switch in the status bar turns it off and on (`debug-that.followAgent`); a session you disconnect from is left alone until it ends.
- The agent can bring a window in with `dbg ide attach`, and see the open windows with `dbg ide` (debug-that CLI 0.14 or later).

## 0.1.0

First release.

- Attach VS Code to the program an agent debugs with `dbg`, or launch it from VS Code for the agent to join.
- One set of breakpoints: the agent's show in the editor, conditions and log messages included; yours are the agent's to see. Remove, disable or edit any of them in the gutter.
- Steps, pauses and evaluations on either side show on the other; the agent's commands are echoed in the Debug Console.
- Attach before the agent starts a program, and VS Code waits for it.
- The status bar shows agent sessions you are not debugging yet; one click joins them.
