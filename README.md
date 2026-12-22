# Hardware Monitor

A glassy hardware monitor for Windows 11. It shows what your PC is doing right now, remembers what it did before, and can stress test and overclock your graphics card.

Free and open source, under the MIT license.

![The main window, with processor, graphics card, temperature, memory, drive, network and app panels](docs/dashboard.png)

*The pictures use made-up readings.*

## What it does

- **Live graphs** for processor, graphics card, memory, drive and network, with temperatures in °C or °F.
- **Where your network traffic goes**, app by app, such as Google, Steam or your own network.
- **History and records**: averages, highs and lows for up to 90 days, and what crashed.
- **Small bars on the taskbar** when you close the window. Click them to open it again.
- **Stress tests** for the processor, memory, graphics card and drive. They check for mistakes, and stop if the graphics card or drive gets too hot.
- **Overclocking** for NVIDIA cards, by hand or automatically, with a before and after comparison.
- **Free up memory** and **Reset**, which closes the apps you choose.
- **A connection for AI apps**, so they can check what's free before they start heavy work.

![The overclock window, with speed sliders and a table comparing normal and overclocked results](docs/overclock.png)

![The Reset window, listing open apps with checkboxes](docs/reset.png)

## Install

You need Windows 11 and [Node.js 24](https://nodejs.org) or newer. There is nothing else to install.

1. Download this project (**Code**, then **Download ZIP**) and unzip it, or clone it.
2. In that folder, run:

   ```powershell
   node launch.mjs
   ```

3. For a desktop icon, run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File shortcut.ps1
   ```

The first start takes a few seconds, because it builds its small Windows programs with the compiler that comes with Windows.

To stop it completely, right-click the bars on the taskbar and choose **Stop recording and quit**.

## Good to know

- Graphics card readings, overclocking and the graphics temperature need an NVIDIA card. Everything else works without one.
- Windows doesn't report processor temperature, so it isn't shown.
- Its own window needs two Microsoft WebView2 files that come with the Visual Studio Build Tools. Without them, it opens in a Microsoft Edge window, which works the same.

### Overclocking

Overclocking is at your own risk. Too much speed can crash games or freeze the PC, so save your work first.

- Windows asks for your permission before the first change.
- New settings go back by themselves unless you choose to keep them.
- Restarting the PC always brings back normal speed.

### Privacy

Everything stays on your PC, in `.hardware-monitor` in your user folder. There is no account and no tracking. The names of files being written are shown live and never saved. To name the companies your apps connect to, it uses a built-in list and your own DNS server.

## Connect an AI app

Any app that supports MCP can ask the monitor what's free. For Claude Code, use the folder you unzipped to:

```powershell
claude mcp add --scope user hardware-monitor -- node "C:\path\to\hardware-monitor\mcp.mjs"
```

It adds four tools: `get_resources`, `wait_for_room`, `reserve` and `release`. None of them can close apps or change settings.

## Tests

```powershell
npm test
```

This checks the safety rules with pretend hardware, so your own settings aren't touched.

## License

[MIT](LICENSE). Not affiliated with NVIDIA, Microsoft or Anthropic.
