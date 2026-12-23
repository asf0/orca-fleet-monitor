<div align="center">

<img src="media/icon.png" alt="Fleet Monitor icon" width="112" height="112">

<h1>Fleet Monitor</h1>

<p>
<b>A system monitor for every machine your Orca reaches.</b><br>
Live CPU, memory, per-core load and the busiest workspaces for this computer and every paired Orca server, in one sidebar panel. It runs over Orca's own pairing, and needs no SSH (which is there, off by default, for [headless servers' GPUs](#gpus-and-specs-of-a-headless-server)).
</p>

<p>
<a href="https://github.com/mswdev/orca-fleet-monitor/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/mswdev/orca-fleet-monitor?style=flat-square&label=release&color=3b82f6"></a>
<a href="https://github.com/mswdev/orca-fleet-monitor/actions/workflows/ci.yml?query=branch%3Amain"><img alt="Tests on main" src="https://img.shields.io/github/actions/workflow/status/mswdev/orca-fleet-monitor/ci.yml?branch=main&style=flat-square&label=tests"></a>
<a href="https://github.com/mswdev/orca-fleet-monitor/actions/workflows/ci.yml?query=branch%3Amain"><img alt="Line coverage of src and panel" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fmswdev%2Forca-fleet-monitor%2Fbadges%2Fcoverage-summary.json&query=%24.total.lines.pct&suffix=%25&label=coverage&color=2ea043&style=flat-square"></a>
<img alt="Requires Orca 1.4.248 or later" src="https://img.shields.io/badge/Orca-1.4.248%2B-3b82f6?style=flat-square">
<img alt="Fleet Monitor is built and tested on macOS" src="https://img.shields.io/badge/macOS-supported-2ea043?style=flat-square">
<img alt="Linux and Windows work: confirmed by a user on 1.2.1, and 1.3 checked on a Windows 11 desktop" src="https://img.shields.io/badge/Linux%20and%20Windows-working-2ea043?style=flat-square">
<a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-6e7781?style=flat-square"></a>
</p>

<p>
<a href="#install">Install</a> ·
<a href="#what-it-shows">What it shows</a> ·
<a href="#two-levels-of-detail">Basic and full</a> ·
<a href="#memory">Memory</a> ·
<a href="#memory-alerts">Alerts</a> ·
<a href="#settings">Settings</a> ·
<a href="#in-the-background">Background and privacy</a> ·
<a href="#requirements-and-limits">Limits</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="media/readme/hero-light.png">
  <img src="media/readme/hero-dark.png" width="830" alt="The Fleet Monitor panel: the overview with five sample machines, each with its health, how long ago its newest reading came, its CPU and memory, beside one machine's detail. Its CPU and memory charts are drawn in the colour of each level the machine was at, with bands at the health thresholds and the peak marked, above the load on each core, the busiest workspaces and system facts.">
</picture>

<p><sub>The overview, and one machine's detail, drawn by the real panel. Every image on this page shows invented sample data.</sub></p>

</div>

Fleet Monitor is a plugin for [Orca](https://github.com/stablyai/orca). It puts live performance stats for all your machines in Orca's right sidebar: CPU and RAM for this computer and for every remote machine you have paired, with 30 minutes of history. If you would otherwise open an activity monitor or task manager on each machine to find out which one is busy, this shows them side by side.

A paired server shows up without anything installed on it. Install Fleet Monitor there as well and you get measured CPU, the load on every core, network, disk, GPU and battery readings, its busiest processes and, on a Mac, real RAM usage.

To install it on this computer, [open it in Orca](https://orca.dev/plugins/mswdev.fleet-monitor?catalog=community) or run:

```sh
orca plugin install mswdev.fleet-monitor
```

[Install](#install) has the command for a paired server.

> [!NOTE]
> Fleet Monitor is built and tested on macOS. It also runs on Linux and Windows: a user confirmed both on 1.2.1, each as this computer and as a paired server, and 1.3 gives them the Activity tab. 1.3 was checked on a Windows 11 desktop against Task Manager, both as this computer and as a server paired with a Mac. A few readings are still a Mac's only, and [Requirements and limits](#requirements-and-limits) lists them. It needs the Orca desktop app, version 1.4.248 or later.

## What it shows

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/demo-dark.gif">
  <source media="(prefers-color-scheme: light)" srcset="media/readme/demo-light.gif">
  <img src="media/readme/demo-dark.gif" align="right" width="300" alt="The panel in use: the overview updates, a click on one machine opens its detail, Activity shows its network, disk and GPU readings and its processes, Overview brings the charts back, and Back returns to the overview.">
</picture>

The panel opens on an overview with one card per machine. Click a card for that machine's detail. Drag a card to put the machines in your own order, which the panel remembers on that computer. On a touch screen, hold a card for a moment first. With the keyboard, Alt (Option on a Mac) and an arrow key move the focused card.

- Each card has the machine's health, its CPU and memory, a 30-minute sparkline of each, and how long ago its newest reading came, counting up every second until the next one arrives.
- The detail has CPU and memory charts of the last 30 minutes. Each part of a line is drawn in the colour of the level it was at, faint bands mark the thresholds that health is judged on, a soft band behind the line shows each minute's lowest and highest reading, and the peak is marked where it happened. Point at a chart, or tab to it and use the arrow keys, to read any minute. The detail also has the load on every core (P-cores and E-cores apart on Apple silicon), the five busiest workspaces, load averages, uptime, the chip, and what Orca itself is using.
- The detail lists each GPU with its utilisation, memory, temperature, power draw and limit, and core and memory clocks, under a chart of the busiest one's last 30 minutes. Linux reads NVIDIA GPUs with `nvidia-smi` and AMD ones with `amd-smi`, which has to be installed; a Windows computer without a battery reads NVIDIA GPUs. A GPU inside the CPU (a Ryzen AI Max's, say) shows the memory it shares with the computer. A figure a GPU does not report is a dash.
- **Specs** says what the machine is: its model, operating system and kernel, CPU with its cores, threads and highest clock, RAM, GPUs with their memory and driver, and storage. A basic machine has its cores and RAM.
- On a machine running Fleet Monitor, the System section has the CPU's and the GPU's temperature, in °C, or in °F with **Temperatures in Fahrenheit** on. They are read without administrator rights and with nothing to install: on a Mac from its SMC, on Linux from the kernel's hardware sensors and `nvidia-smi`. Windows gives the CPU's own sensor only with administrator rights, so a Windows machine has its hottest ACPI thermal zone instead, labelled as one, and a Windows desktop with an NVIDIA GPU has that GPU's from `nvidia-smi`. A figure a machine does not report has no row. [Requirements and limits](#requirements-and-limits) has what each platform gives.
- On a Mac running Fleet Monitor, memory is real RAM usage with its breakdown, swap and the kernel's pressure level. On a Windows computer running it, memory has the figures from Task Manager's memory page. [Memory](#memory) has the details.
- On any machine running Fleet Monitor, the detail has two tabs. **Overview** is everything above. **Activity** has network, disk, GPU and battery readings and the machine's processes, to search and sort. [Activity](#activity) has the details.
- While a machine's memory is strained or critical, its Memory card names the process using the most memory and how much it uses, when that is at least 5% of the machine's RAM. A machine short of memory can pause reading its processes; the card then gives the last figure it has, for up to 15 minutes, and says how old it is.
- Health has four levels: OK, busy, strained and critical. It is the worse of the CPU level and the memory level, and the detail says why, for example "Strained: CPU 86% ≥ 85%".
- A desktop notification tells you when a machine's memory reaches Strained or Critical, and when a machine stops answering while its memory is short. [Memory alerts](#memory-alerts) has the details.
- Each level is drawn as one to four bars as well as a colour, so you can read it without the colour.
- A machine that goes offline keeps its last readings and says when it was last seen.
- Charts glide to each new reading, and figures count up or down to their new values. With your system's reduce motion setting on, everything changes at once.
- The foot of the overview shows which version of Fleet Monitor this computer runs. A machine's detail lists the version it runs. When one machine runs an older version than another, its card has a red **Outdated Version** tag, and its detail says which version is newer and how to update it there: the exact command, when the panel can tell how it was installed, or where to find it in settings.
- Each card shows which version of Orca the machine runs, small at its bottom right, and the detail lists it. It turns red when another of your machines runs a newer one, and pointing at it names that machine. Orca tells Fleet Monitor only which version it runs, not which releases exist, so machines all on the same version are all shown as current.
- A status bar item names the machine that most needs attention, such as `Mac Studio strained · 1 offline`, and lists every machine in its tooltip. Clicking it opens the panel.
- Colours follow your Orca theme, light or dark. A reading at an OK level is drawn in the same green as an OK machine's dot, because Orca's theme accent is its text colour. You can pick your own colour for each level in [Settings](#settings).

To add a machine, pair it in Orca under **Settings → Remote Orca servers → Add server**. The panel's **+** button shows the same hint.

<sub>The clip runs at five times real speed. In Orca a reading arrives every 5 seconds.</sub>

<br clear="right">

## Two levels of detail

A paired server appears at the basic level as soon as Orca reaches it. Install Fleet Monitor on that server too and it moves to the full level. This computer is always full.

A server that runs Orca's headless server instead of the desktop app stays at basic for now. That server does not load plugins yet, so Fleet Monitor cannot be installed on it. This covers a WSL host, the server-only Linux install, and `orca serve` on Linux, which uses it by default. Its GPUs and specs can still be read [over SSH](#gpus-and-specs-of-a-headless-server).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="media/readme/level-basic-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="media/readme/level-basic-light.png">
    <img src="media/readme/level-basic-dark.png" width="396" alt="Basic, nothing installed on the remote: a machine's CPU figure is labelled an estimate, with a note that it comes from the load average and does not count towards health.">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="media/readme/level-full-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="media/readme/level-full-light.png">
    <img src="media/readme/level-full-dark.png" width="396" alt="Full, Fleet Monitor on the remote too: measured CPU with a 30-minute chart and the load on each of 16 P-cores and 8 E-cores.">
  </picture>
</p>

| | Basic | Full |
| --- | --- | --- |
| Needs on the remote | Nothing | Fleet Monitor installed and running |
| CPU | An estimate from the load average, labelled as one | Measured. On Windows, the figure Task Manager shows: time busy, which Windows 11's Task Manager has shown since 2025 |
| Per-core load, P-cores and E-cores | No | Yes |
| Memory | What Orca reports: memory used, or for a Mac its memory-pressure percentage, labelled "memory pressure" | RAM used out of the total. On a Mac, also its breakdown, swap and the kernel's pressure level. On Windows, also available, committed, cached and the two pools |
| Network, disk, GPU and battery | No | Yes, each where the machine reports it |
| CPU and GPU temperature | No | Yes, each where the machine reports it |
| Each GPU's memory, clocks and power; the machine's specs | Only [over SSH](#gpus-and-specs-of-a-headless-server) | Yes, each where the machine reports it |
| Processes | No | Every process on this computer, the busiest 60 or so on a paired server |
| Busiest workspaces | Yes | Yes |
| Orca's own CPU and memory | Yes | Yes |
| Load average | 1 minute | 1, 5 and 15 minutes |
| Uptime and chip | No | Yes |

The basic CPU figure is the 1-minute load average divided by the number of cores. Load also counts threads waiting to run and, on Linux, threads waiting for disk, so the estimate can be far from real CPU use. The panel labels it as an estimate wherever it appears and does not colour it by the CPU thresholds. It never sets a machine's health or the status bar. Windows has no load average, so a basic Windows server shows no estimate and the panel says so.

How each level is read:

- Basic comes from the Orca CLI, `orca diagnostics memory --environment <server>`.
- Full adds a short reading that the remote's copy of Fleet Monitor writes to its own plugin log every 5 seconds. This computer reads it back with `orca plugin logs`. [What a machine publishes](#what-a-machine-publishes) lists what is in it.

While a panel is open, Fleet Monitor checks basic machines about every 30 seconds for a newly installed copy, so a machine moves to full shortly after you install it there. If a full machine's readings stop arriving, it goes back to basic, within about 20 seconds while a panel is open, and returns to full when they start again.

If a machine stays at basic after you install Fleet Monitor on it, its detail screen says why. Either the plugin is installed there but not running, or it is running and its readings are not arriving, which usually means **Publish this machine's readings** is off on that machine.

### GPUs and specs of a headless server

Orca itself reports nothing about a machine's GPU, and its headless server cannot run Fleet Monitor. For such a machine, this computer can ask over SSH instead. It is off until you fill in **SSH for headless machines** in Fleet Monitor's settings with the machine's name in Orca and an alias from your `~/.ssh/config` or a `user@host`:

```
gpu-box = gpu-box, lab = ubuntu@192.168.1.20
```

- Connect to each machine once from a terminal first (`ssh gpu-box`). Fleet Monitor never accepts a new key for that machine and never answers a password prompt, so you need a key that works without typing anything, from a file or your key agent. (A jump host in your `~/.ssh/config` goes by that file's own rules.)
- It is read about every 15 seconds, only while a panel is open, and only while that machine has no Fleet Monitor of its own sending readings. The machine stays at the basic level, and CPU and memory still come from Orca.
- For an AMD GPU, install `amd-smi` there and add your user to the `render` and `video` groups.
- An entry without `=` stands for the machine of that name: `ubuntu@192.168.1.20` for one that Orca calls `192.168.1.20`.
- If two paired machines have the same name, use the id `orca environment list` shows instead.
- When it does not work, the machine's detail says why. It is tried again after a minute, then less and less often, or after 10 minutes when the key or the host key was refused, and at once when you save the settings. An entry that is not the name of one paired machine is noted in the plugin's log (`orca plugin logs`).

It is meant for Linux machines. [What the plugin is allowed to do](#in-the-background) has exactly what it runs.

## Memory

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/memory-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="media/readme/memory-light.png">
  <img src="media/readme/memory-dark.png" align="right" width="320" alt="The memory section of a full machine's detail.">
</picture>

What a machine reports about memory depends on its level.

A Mac running Fleet Monitor reports real RAM usage. The figure is computed the way Activity Monitor computes Memory Used. In a five-minute side-by-side check on a 64 GB Mac, the two differed by 0.1 GB on average, and swap used matched exactly. With it come app memory, wired memory, compressed memory, cached files, swap used, and the kernel's memory pressure level, which is normal, warning or critical.

A Windows computer running Fleet Monitor 1.3 reports RAM in use as Task Manager does (the total less what is available), with the other figures on Task Manager's memory page: available, committed out of the commit limit, cached (the standby and modified lists), paged pool and non-paged pool. Windows has no pressure level to report, so its memory level is RAM in use measured against the memory thresholds (75, 88 and 95% by default).

A Mac without Fleet Monitor reports only Orca's memory-pressure percentage. The panel labels that figure "memory pressure", because it does not measure memory used.

The memory level is there to warn you before a machine locks up. Kernel pressure at warning makes a machine Strained, and at critical makes it Critical. RAM used above a threshold you can change, 90% by default, makes it Busy. Memory pressure has its own thresholds (75, 88 and 95% by default), and sustained swapping counts as well.

If one of a Mac's two memory commands fails, Fleet Monitor keeps what the other returned. If both fail, it carries the last reading over the next two, marked with its age, and after that the reading is unknown. The panel says when figures are carried. When Orca reports only free memory for a Mac, which Orca can do for the rest of its run after one slow reading, the panel says memory is unavailable and nothing is judged on it.

<br clear="right">

## Activity

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/activity-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="media/readme/activity-light.png">
  <img src="media/readme/activity-dark.png" align="right" width="320" alt="This computer's Activity tab: network and GPU readings with their last 30 minutes, its battery charge, and its two disks by name with how full each is, above its processes sorted by CPU.">
</picture>

This computer has a second tab in its detail, **Activity**, and so does a paired machine whose Fleet Monitor is new enough: 1.2 or later on a Mac, 1.3 or later on Linux and Windows. Opening a machine always lands on **Overview**, the view described above.

The top of the tab has a reading for each of these that the machine reports. One it does not report, such as the battery of a desktop, is left out.

- Network: what the main network interface receives and sends, with the last 30 minutes of both.
- Disk: how full each local disk is, by name (up to eight), and what all disks read and write together. On a Mac these are the startup disk and the other volumes Finder shows that can be written to (not a mounted installer or the recovery volume); APFS volumes that share one disk's space are one row, named after them all. On Linux they are the filesystems on the machine's own disks and its ZFS pools (each pool's space as `zfs list` gives it), once each, without boot partitions, snaps or container storage; a disk the desktop mounts under `/run/media` goes by its label. In a container whose root is an overlay, the root's own figures are shown as **Startup disk**. On Windows they are the fixed drives, named as Explorer names them, and fixed volumes mounted in a folder. Network shares are never included, and a disk that is slow to answer is left out of that minute's reading. With one disk, the tile names it; with several, each has its own row.
- GPU: how busy the GPU is, with its peak in the last 30 minutes. On Linux only AMD and NVIDIA GPUs report a figure; Intel graphics give none without root. On Windows it needs Windows 10 version 1709 or later.
- Battery: the charge, whether it is charging, and the time to full or to empty when the system has an estimate.

Network is read every 5 seconds, disk traffic every 20, the GPU every 30, and the battery, the list of disks and their space every 60.

Below them is the machine's list of processes. It shows the first 25, and **Show all** shows the rest. You can search by name or process ID, and sort by CPU, memory or name, and on a Mac by energy impact. A row opens to show its process ID, its owner and how long it has been running. The list keeps its order while a row is open or the keyboard is in it, so rows do not move under you.

- Names are program names, and no command line or path is ever shown or published. On a Mac they are the system's short process names, at most 16 characters, so a name can be cut short: Google Chrome Helper shows as `Google Chrome He`. On Linux a process of yours is named by its executable's file name; another user's shows the kernel's short name for it, at most 15 characters, which a process can set itself. So your own scripts show as their interpreter (`python3`, `bash`), and every tool of a multi-call binary shows as that binary (`busybox`). On Windows the name is the program's file name without `.exe`.
- On a Mac and on Linux, CPU is a share of one core, as in Activity Monitor and `top`, so a process busy on four cores shows 400%. On Windows it is a share of the whole computer, as in Task Manager, so 100% is every logical processor busy. Each machine's list keeps its own scale wherever it is shown.
- On Windows the owner comes from `qprocess`, which lists every process's user without administrator rights. Windows editions without it (some Home editions) show no owners.
- Memory is the figure each system's own tool shows. On a Mac it is the footprint in Activity Monitor's Memory column, and a process started in the last two minutes may not have a figure yet and shows a dash. On Windows it is the private working set, as in Task Manager's Memory column. On Linux it is the resident size (`RES` in `top`), which counts memory shared between processes once for each of them.
- Energy impact is the figure `top` reports. Only a Mac has it.

For this computer, the list has every process, up to what one answer to the panel holds; past that it has the busiest, and says so. A paired machine sends only its busiest, about 60 by memory and CPU, and a new list about every 30 seconds. The panel says so under the list, with how old it is. A paired machine whose Fleet Monitor is too old for this has no Activity tab, and its detail says which version to update it to.

The list is asked for only while a machine's Activity tab is on screen and the panel is visible.

<br clear="right">

## Memory alerts

Fleet Monitor sends a desktop notification when a machine's memory runs short:

- at Critical, on the first reading that shows it;
- at Strained, once two readings in a row show it, which on a Mac running Fleet Monitor is about 10 seconds;
- again if it goes on from Strained to Critical, and as a reminder every 10 minutes while it stays Critical, up to five an hour;
- when a machine stops answering, or its readings stop arriving, while its memory was elevated (see below). The notification gives the last reading, for example "Mac mini stopped answering. Last reading, 20 s ago: memory pressure critical, 15.8 of 16 GB used, swap 9.1 GB." The panel, the status bar and its tooltip say the same until the machine's readings come back.

A machine counts as stopped only once a call to it fails, or a fresh read of its log still finds nothing new; not reading it (no panel open with background monitoring off) never counts. Just after this computer wakes from sleep, Fleet Monitor waits a minute before it decides.

Alerts are judged on the machine's own readings, not on how often this computer reads it. A Mac running Fleet Monitor writes a reading every 5 seconds, and each read of its log brings every reading written since the last one, so each counts. For a machine without Fleet Monitor, or with a version before 1.1, each answer from Orca is a reading.

A reading that could not be taken, or one carried over a failed read, is unknown: it neither counts towards an alert nor cancels one that is building. On a Mac that reports its own readings, Orca's figure counts only when it is Strained or Critical, because Orca does not see the kernel's pressure level.

Memory is elevated at any of: kernel pressure above normal, RAM used at 80% or more, 30% or less of memory available, or any swap-outs since the last reading. While a machine's memory is elevated and no panel is open, Fleet Monitor reads it about every 15 seconds instead of every 60, and retries it from 15 seconds when it does not answer. That is about three more CLI calls a minute for that machine, until its memory is back to normal.

How long an alert takes, from the remote Mac's own reading to the notification, in a simulation with every timing at its worst:

- with a panel open, up to about 10 seconds for Critical and 15 for Strained;
- with no panel open and memory already elevated, up to about 20 seconds for Critical and 25 for Strained;
- with no panel open and memory fine until then, up to about a minute, the slow interval.

After two minutes back below Strained, the next time a machine gets there alerts again. A machine gets at most six notifications an hour, and at most three of them for Strained, so a machine that keeps flipping cannot flood you and there is always room for Critical and for "stopped answering".

To check that this computer shows them, run **Fleet Monitor: Send a test alert** from Orca's command palette. Orca reports a notification as delivered once it has handed it to macOS, but Focus, or Orca's notification setting in System Settings, can still keep it off the screen. Only the test shows you. Each notification also writes one line to the plugin's log with what Orca answered.

> [!IMPORTANT]
> With **Monitor in the background** off, paired machines are read, and alert, only while a Fleet Monitor panel is open on this computer. This computer still alerts about itself.

What it cannot catch: a machine that goes from fine to locked up between two reads. With no panel open, a machine whose memory is not elevated is read once a minute. If it runs out of memory and stops answering within that minute, there is no reading of the problem to send, and it shows as offline like any other machine. A Mac on its way to running out usually passes through elevated first, and from then on it is read every 15 seconds and its silence is reported.

## Install

On this computer:

```sh
orca plugin install mswdev.fleet-monitor
```

You can also install it from **Settings → Plugins** in Orca, or with the [Open in Orca](https://orca.dev/plugins/mswdev.fleet-monitor?catalog=community) link.

For the full level on a paired server, run the same command on this computer with that server's name, as `orca environment list` shows it:

```sh
orca plugin install mswdev.fleet-monitor --environment "<server name>"
```

Orca asks before it installs anything that runs code. The first `install` stops with `approval_required`, lists what the plugin would be allowed to do, and prints the exact command, ending in `--approve <fingerprint>`, that installs it. Fleet Monitor never installs anything by itself.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/install-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="media/readme/install-light.png">
  <img src="media/readme/install-dark.png" align="right" width="320" alt="A basic machine's detail screen offering the install command for that machine, with a Copy button.">
</picture>

A basic machine's detail screen gives you the second command already filled in, with a Copy button. If a server's name is not plain text, or another server answers to the same name, the panel uses the server's id instead (`--environment=<id>`).

On a Linux desktop, type `orca-ide` where these commands say `orca`.

<br clear="right">

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Language | Follow Orca | The language of the panel, the status bar item and memory alerts: any language Orca itself comes in. Follow Orca uses Orca's own language. [Languages](#languages) has the details. |
| Fast interval | 5 s | How often machines are read while a Fleet Monitor panel is open. 2 to 60 seconds. |
| Slow interval | 60 s | How often they are read for the status bar while no panel is open. 15 seconds to 1 hour. |
| CPU busy, strained, critical at | 70,&nbsp;85,&nbsp;95&nbsp;% | The thresholds for the CPU level. |
| Memory busy, strained, critical at | 75,&nbsp;88,&nbsp;95&nbsp;% | The thresholds for memory pressure, the share of memory the system no longer has available. |
| RAM used busy at | 90&nbsp;% | A machine whose RAM used passes this counts as Busy. [Memory](#memory) has the other memory rules. |
| OK, Busy, Strained, Critical colour | Empty | Your own colour for each level, if you find Fleet Monitor's green, yellow, orange and red hard to tell apart or would rather have others. Type a hex code such as `#0072b2` or a colour name such as `blue`. Each one colours the dots, level words, lines and bars at that level, in light and dark themes alike, and the figures at Busy and above; healthy charts take the OK colour, while figures at OK stay in the text colour. Leave one empty for Fleet Monitor's own. |
| Temperatures in Fahrenheit | Off | Shows the temperatures in a machine's System section in °F instead of °C. |
| Show Star on GitHub | On | Shows the Star on GitHub link at the foot of the panel. Turn it off to hide it; the version number stays. |
| Alert when memory runs short | On | Sends a desktop notification when a machine's memory reaches Strained or Critical, or when it stops answering while its memory is short. [Memory alerts](#memory-alerts) has the details. |
| Orca CLI path | Empty | Leave it empty to find the CLI that ships with this Orca. On Windows that is `orca.exe`; a path to `orca.cmd` uses the `orca.exe` beside it. |
| SSH for headless machines | Empty | Reads the GPUs and specs of machines that run Orca's headless server with your own `ssh`: `machine = ssh-alias`, with commas between. Empty, SSH is never used. [GPUs and specs of a headless server](#gpus-and-specs-of-a-headless-server) has the details. |
| Publish this machine's readings | On | Writes a short reading to this plugin's log every 5 seconds, so a paired desktop can show this machine at the full level. It also writes the names and owners of its top processes about every 30 seconds. |
| Monitor in the background | On | Reads machines on the slow interval while no panel is open, to keep the status bar current and to send memory alerts for paired machines. Off, paired machines alert only while a panel is open. |

## Languages

Fleet Monitor speaks every language Orca itself comes in: English, Simplified Chinese (简体中文), Traditional Chinese (繁體中文), Korean (한국어), Japanese (日本語), Spanish (Español), French (Français), Portuguese (Português), Russian (Русский), Turkish (Türkçe) and German (Deutsch). By default it follows Orca's own language; the **Language** setting picks one instead. A language Fleet Monitor has no translation for (one a language-pack plugin adds to Orca, say) is shown in English. Before a panel has opened since the plugin started, the status bar and alerts follow the operating system's language, because Orca tells only panels its language.

Orca shows a plugin's setting names, descriptions and command names as the plugin's manifest writes them, in one language, so those stay in English. The language setting lists each language in its own name.

To add a language, copy `panel/locales/en.mjs` to a file named for the language (`ja.mjs`, `pt-BR.mjs`), translate its strings, add it to `panel/locales/index.mjs`, and add its id and name to the `language` setting in `orca-plugin.json`. Any string left out shows in English. `npm test` checks that each file's keys and placeholders match English. The translations other than English were written with an AI translator agent (`.claude/agents/fleet-translator.md`), using Orca's own translation of each language for its terms, and have not all been checked by native speakers yet: corrections are welcome. To add a language with it, ask Claude Code to run the `fleet-translator` agent for that language; `node tools/check-locale.mjs panel/locales/<id>.mjs` checks a file by hand.

## In the background

Each installed copy runs a worker for as long as the plugin is enabled. With no panel open, the worker does two things:

- It publishes this machine's readings every 5 seconds and its top processes every 30. **Publish this machine's readings** turns that off.
- It reads every machine its Orca reaches every 60 seconds, the slow interval, to keep its status bar item current and to send memory alerts. **Monitor in the background** turns that off.

On a server that has Fleet Monitor only so that a desktop can show it at the full level, nobody looks at the status bar. Turn **Monitor in the background** off there. The server then makes no CLI calls unless one of its own panels is open, and it keeps publishing. The setting is on by default everywhere because Orca gives a plugin no reliable way to tell such a server from a desktop. On a desktop with it off, the status bar sums up this computer only, and paired machines send no alerts while no panel is open.

### What polling costs

Reading a machine means running the Orca CLI, one short-lived process per read. Each takes a few tenths of a second, most of it start-up.

- Fleet Monitor reads machines every 5 seconds only while a panel is open. Otherwise it reads them every 60 seconds, or not at all with background monitoring off. A machine whose memory is elevated is read about every 15 seconds until it recovers ([Memory alerts](#memory-alerts)).
- While a panel is open, the diagnostics call for a full machine, and for this computer, runs every 15 seconds instead of every 5.
- At most two reads run at once. A machine that fails to answer moves to two slots of its own, so it can hold up the others for one call at most, until the 15-second timeout.
- Fleet Monitor retries an unreachable machine with a growing delay, up to 5 minutes.
- While a panel is open, each machine that answers is asked which version of Orca it runs (`orca status`) every 5 minutes, and at once when it comes back from offline. With no panel open it is not asked.
- While a machine's Activity tab is on screen, the panel asks for its processes every 5 seconds for this computer and every 10 seconds for a paired machine. The full list for this computer is read only while asked for; its lighter 30-second reading, which names the largest process and feeds the published top list, runs in the background.

Measured on a Mac, the worker uses about 1% of one core with nobody looking. Reading the temperatures adds one `osascript` run every 30 seconds, about 0.07 seconds of CPU and 28 MB for a tenth of a second on an M1 Max. While this computer's Activity tab is open, it uses about 8% of one core to read its processes, and stops 20 seconds after the tab closes. On Linux nearly everything is read from files, under `/proc` and `/sys` and, for the names of process owners, `/etc/passwd`: reading 1,000 processes took about a tenth of a second of CPU in a test VM. On Windows the figures come from one PowerShell process that Fleet Monitor starts with its first reading and keeps running. On a Windows 11 desktop with 32 logical processors and about 430 processes, it held about 150 MB (130 MB private) and answered each request in 10 to 50 ms, after a first answer that took 6 to 7 seconds. With nobody looking, it and the worker used about 0.6% of one core between them. With this computer's Activity tab open, they used about 1.3%, and a full process list took about 30 ms.

### What a machine publishes

With **Publish this machine's readings** on, which is the default, the worker writes one line to its own plugin log every 5 seconds. The line starts `FLEETMON1` and holds:

- the hostname, platform, architecture, OS release and CPU model;
- the number of cores, the uptime, total and per-core CPU use, and on Apple silicon which cores are performance cores and which are efficiency cores;
- the load averages, and the memory figures listed under [Memory](#memory);
- the network, disk, GPU and battery readings listed under [Activity](#activity), including the name of the network interface in use and the names of its local disks;
- the CPU's and the GPU's temperature, or on Windows the thermal zone's and an NVIDIA GPU's;
- on Linux, and on a Windows computer without a battery, each GPU's name, utilisation, memory, temperature, clocks and power, and their driver's version;
- the machine's model, operating system, number of physical cores and highest CPU clock;
- the version of Fleet Monitor it runs;
- a random id for the worker run, a sequence number and the time.

About every 30 seconds it also writes a line starting `FLEETPS1` with its top processes, about 60 by memory and CPU, and the number of processes running. For each one it holds the process ID, the parent's process ID, the name as described under [Activity](#activity) (never arguments or a path, though on Linux another user's process can have set its own short name), the owner's user name, CPU, memory, the start time and, on a Mac, energy impact.

The same log gets one line for each memory alert the machine shows, with the alert's title, which names the machine the alert is about, and whether Orca delivered it.

Anyone who can read that machine's plugin logs can read these lines. That means someone on that machine, and any Orca paired with it (`orca plugin logs <key> --environment <machine>`). Nothing is sent anywhere else, and the panel makes no network requests. The worker makes none of its own either, except to machines you list under **SSH for headless machines**. With the setting off, other machines show this one at the basic level.

<details>
<summary>What the plugin is allowed to do</summary>

Fleet Monitor is a full-access (`trusted-worker`) plugin: its worker runs as a Node process on your machine.

- It asks for two capabilities: `settings:own`, and `notifications:show` for the memory notifications. It adds one panel, one status bar item and two commands, **Show Fleet Monitor** and **Fleet Monitor: Send a test alert**.
- It runs these Orca CLI commands, all read-only: `environment list`, `host list`, `diagnostics memory`, `plugin list`, `plugin logs` and `status`. The last four also run against paired servers.
- It runs `plugin open` on this machine when you click the status bar item.
- For machines you list under **SSH for headless machines**, and no others, it runs this computer's `ssh` with one fixed command (`sshCommand` in `src/ssh.ts`). There the command runs `nvidia-smi`, `amd-smi metric` and `amd-smi static`, and reads files under `/proc`, `/sys` and `/etc/os-release`. It writes and installs nothing, and leaves a GPU that is asleep alone. `ssh` runs with `BatchMode` and `StrictHostKeyChecking` on and agent, X11 and port forwarding off. Because Orca does not pass `SSH_AUTH_SOCK` to plugins, the worker finds your key agent again with `launchctl getenv SSH_AUTH_SOCK` on macOS, or `systemctl --user show-environment` and its usual places under `/run/user` on Linux.
- On macOS it runs `vm_stat` and `sysctl` with each 5-second reading, to measure memory, swap and memory pressure, and `sysctl -n hw.perflevel0.logicalcpu hw.perflevel1.logicalcpu` once, to learn which cores are which. It also runs `ps` and `top` for the process list, `netstat` and `route` for the network, `ioreg` for disk traffic and the GPU, `mount` once a minute for the list of disks, `pmset` for the battery, and `osascript` every 30 seconds for the temperatures, with a short script that reads its chip's temperature keys from the SMC (it asks the SMC for nothing but a key's type and its value). On Linux it reads files under `/proc` and `/sys`, among them the name of each process's executable, and `/etc/passwd` for the names of process owners, and runs `nvidia-smi` and `amd-smi` for the GPUs when an NVIDIA or an AMD driver is loaded and `zfs list` once a minute when a ZFS pool is mounted. On Windows it keeps one Windows PowerShell process running and asks it for the memory, network, disk, drive, GPU, battery, thermal zone and process figures, which come from .NET, the system's performance counters and, for the list of drives once a minute, WMI's `Win32_Volume`. On a Windows computer with no battery it runs NVIDIA's `nvidia-smi.exe` every 30 seconds, where NVIDIA's driver has put it, for each GPU's readings. It runs `qprocess *` for the names of process owners, at most every 2 seconds and usually every 10, and `taskkill` to end a CLI call that timed out.
- Once at each start, for the specs, it runs `sw_vers -productVersion` and `sysctl -n hw.model hw.physicalcpu` on macOS, and on Linux reads `/etc/os-release` and files under `/sys/class/dmi` and `/sys/devices/system/cpu`.

</details>

<details>
<summary>How it treats data from other machines</summary>

Fleet Monitor treats a paired server, the CLI's answers about it and the lines in its log as untrusted. A broken or hostile server must not break the panel for the others.

- It cuts every name, error message and list from another machine to a fixed length and count as it arrives. Plugin keys and environment ids must look like one before they go into a CLI argument.
- It replaces Unicode bidirectional controls in that text with U+FFFD, so they cannot reorder what the panel or status bar draws.
- It bounds the values in a published reading too: cores, uptime, memory and the interval.
- Only plain data reaches the panel, and it always fits Orca's size limits. History is thinned first, then detail is dropped, then machines are left out and counted.
- The panel puts remote text into the page as text, never as markup.

</details>

## Requirements and limits

- Orca 1.4.248 or later.
- The Orca desktop app. The panel is not made for Orca's browser client (`orca serve` opened in a web browser).
- macOS, Linux or Windows, for this computer and for paired servers. Fleet Monitor is built and tested on macOS. On Linux and Windows it has had one user's check so far: a Windows desktop and a Linux machine on 1.2.1, each showing the other at the full level. 1.3 was also checked on a Windows 11 desktop with an NVIDIA GPU: the CPU, GPU, memory and process figures against Windows' own counters (the CPU against the time-busy figure Task Manager shows, since 1.3.1), and the view of it from a paired Mac. Windows needs 1.2.1 or later, because earlier versions could not run the Orca CLI there. The Activity readings 1.3 adds run on Linux, Windows and macOS machines in CI with every change, but those machines have no GPU worth the name and no battery. The GPU reading has been checked on Windows with an NVIDIA GPU; it and the battery are still unchecked on real Linux hardware, and the battery on a Windows laptop.
- Each paired machine's version, and the names of its disks, need Fleet Monitor 1.4 or later there and on this computer. A paired machine on an older version shows as older than 1.4.0, and its disk tile shows its startup disk without a name.
- Some readings are a Mac's only: swap and the kernel's pressure level, the split into P-cores and E-cores, and energy impact. Windows has its own memory breakdown (Task Manager's) and no load average.
- History covers the last 30 minutes. The worker keeps it in memory, so it starts again whenever Orca or the plugin restarts. So does what it has already alerted about: after a restart, a machine that is still short of memory alerts again.
- When a machine reaches the full level, the readings still in its log, about the last 14 minutes on a machine that also publishes its processes (16 otherwise), fill the gaps in its history. They are added only where there is no reading yet.
- The Activity tab (network, disk, GPU, battery and processes) needs Fleet Monitor 1.2 or later on a Mac and 1.3 or later on Linux and Windows. That goes for both ends: the paired machine's copy reads the figures, and this computer's copy shows them. A 1.2 desktop shows a 1.3 Linux or Windows server's network, disk, GPU and battery, but no processes. On a Windows machine where PowerShell or the performance counters are not available to Fleet Monitor (a locked-down machine, or a standard user's background service), Activity has disk space and little else, and the panel says why.
- Each GPU's memory, clocks and power, and most of the specs, need this version on both ends. `amd-smi` was checked on one machine, a Radeon 8060S (Ryzen AI Max+ 395) with ROCm 10.1, over SSH. Discrete AMD cards follow AMD's source and NVIDIA's figures recorded output; neither has been checked on real hardware yet. A Mac's GPU, an Intel one, and an AMD one on Windows have no memory, clocks or power.
- Temperatures need Fleet Monitor 1.5 or later on the machine and on this computer. What each platform gives:
  - A Mac: the hottest CPU core and the hottest GPU sensor, from the SMC keys its chip has, as the [Stats](https://github.com/exelban/stats) app lists them for the M1 to M6, the A18 Pro and Intel Macs. A chip not on that list has no temperature rows. Some GPUs switch their sensors off when idle (an M2 Pro's within a second; an M1 Max's do not), and the row then reads "–" and "idle". An M2 Max's cores do the same while it is quiet, so on an M2 the CPU row then comes from sensors beside the cores that read the whole time, which read within a degree of the hottest core under load. The keys were checked on an M1 Max and an M2 Max; the other chips' have not been checked on real hardware.
  - Linux: the CPU from `coretemp`, `k10temp`, `zenpower` or a SoC's thermal zones (a Raspberry Pi's, a Rockchip RK3588's), else the CPU's thermal zone. The GPU from `amdgpu`, `nouveau`, `i915`, `xe` or a SoC's GPU zone, and from `nvidia-smi` in the run that already reads its utilisation. A GPU that is asleep is not woken to be asked.
  - Windows: the CPU's own sensor needs administrator rights, so a Windows machine shows its hottest ACPI thermal zone, as **Thermal zone**. On many desktops that zone is the motherboard's, or reads a fixed value, or is missing. The GPU's temperature comes from `nvidia-smi`, so only an NVIDIA GPU has one (checked on an RTX 4090), and only on a computer with no battery: a laptop's NVIDIA GPU sleeps while the integrated one works, `nvidia-smi` would wake it, and Windows gives no plain way to tell first. Other GPUs' sensors are only reached through native code that PowerShell would have to compile, which security tools treat as an attack.
  - The Linux and Windows readers run in CI's virtual machines with every change, but those machines have no sensors worth the name. They have not been checked on real hardware yet.
- Only Apple silicon reports the split into P-cores and E-cores. Which core is which was measured on an Apple M2 Max, and other Apple chips are assumed to number their cores the same way. Where the split is unknown, the panel draws the cores as one group.

## Development

```sh
orca plugin validate .
orca plugin test .       # unit tests, synthetic data only
npm install              # dev dependencies, for type-checking only
npm run typecheck        # orca plugin types ., then TypeScript with --noEmit
```

There are no runtime dependencies and no build step. Orca runs the TypeScript as it is. Type-checking needs Orca's typings, which `orca plugin types .` writes to `.orca/types/`, and Node's, which `npm install` adds to `node_modules/`. Orca ignores that folder.

`.npmrc` turns off npm's `node_modules/.bin` links, because Orca refuses symlinks anywhere in a plugin folder. Run TypeScript with `npm run typecheck` and leave `npx tsc` alone.

### Previewing the panel

`tools/preview/` runs the real panel against a stand-in for Orca, fed with invented sample data (`tools/preview/sample-fleet.mjs`, and `tools/preview/activity-sample.mjs` for what 1.2 adds). It covers every state in light and dark and with invented host themes, at 220, 360 and 700 px. Two of the host themes, `orca-dark` and `orca-light`, set the accent to the text colour, as Orca's own themes do, `version=1.4.0` in the address shows versions, with the Mac mini on an older one, `orca=1.4.287` shows each card's Orca version, the Mac mini's one release behind, and `ok=`, `busy=`, `strained=` and `critical=` try the colour settings (`ok=%230072b2`); `tools/preview/activity.html` has each state of the Activity tab. No real machine names appear, so its images are safe to publish.

```sh
npm run preview                       # then open http://127.0.0.1:4173/tools/preview/
node tools/shoot-preview.mjs          # the listing images in media/
node tools/preview/shoot-readme.mjs   # the images on this page, in media/readme/
node tools/preview/shoot-activity.mjs --playwright <path to playwright-core>   # each Activity state, to compare with a design
```

Both capture scripts use a locally installed Chrome, Chromium or Edge (`--chrome <path>` to choose one) and download nothing. The README script needs Node 22 or later, and `ffmpeg` on the PATH for the animation. Run it again whenever the panel's look or the sample data changes.

### Reading the real fleet once

`tools/poll-once.ts` reads every machine once through the real CLI, outside Orca, and prints a summary with names replaced by placeholders:

```sh
env -i PATH=/usr/bin:/bin HOME="$HOME" TMPDIR="$TMPDIR" ELECTRON_RUN_AS_NODE=1 \
  /Applications/Orca.app/Contents/MacOS/Orca tools/poll-once.ts
```

### Running the readers on a real machine

`tools/smoke-system.ts` runs this computer's real network, disk, GPU, battery, temperature and process readers for about 25 seconds, outside Orca, and prints what they read. It exits with an error when a reading every machine has is missing or out of shape. CI runs it on Linux, Windows and macOS machines, because the unit tests only feed the parsers recorded text:

```sh
node tools/smoke-system.ts
```

To see what the panel would show with real figures, `tools/capture-snapshot.ts` runs the worker on this computer against the real Orca CLI for a minute and writes what the panel would be given: every paired machine's state and process list. `tools/preview/shoot-capture.mjs` renders a capture with the real panel, at a sidebar's width and in both themes. Capturing on two paired computers shows each one's own view next to the other's view of it. A capture holds real host and process names, so keep it under `.orca/`, which git ignores.

```sh
ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca tools/capture-snapshot.ts --out .orca/captures/here.json
node tools/preview/shoot-capture.mjs --file .orca/captures/here.json --out /tmp/shots --playwright <path to playwright-core>
```

### Layout

- `src/` is the worker: sampler, beacon, poller, merge, health, history, bridge, bounds, settings and status bar. It schedules on its own steady clock (`steadyClock` in `src/worker.ts`), which a wall clock set back does not move. Network, disk, GPU, battery and processes have one set of readers per platform: `mac-system.ts` and `processes.ts`, `linux-system.ts` and `linux-processes.ts`, and `win-system.ts` and `win-processes.ts` with the PowerShell process they share in `win-host.ts`. `gpu-devices.ts` and `amd-smi.ts` read each GPU, `specs.ts` what the machine is, and `ssh.ts` both of a headless machine.
- `panel/` is plain HTML, CSS and JavaScript modules. `i18n.mjs` says everything, the worker's words included, from one file per language in `panel/locales/`. `fleet-binding.mjs` keeps the fleet current and turns it into the panel's model, `view.mjs` draws that model, `activity.mjs` draws the Activity tab and the memory line from its own view-model, and `style.css` holds the design.
- `test/` has unit tests for both, run by `orca plugin test`. The panel's drawing is tested in a small fake DOM (`test/fake-dom.ts`) that refuses to parse any string as markup.
- `media/` has the icon, cover and screenshots the manifest lists, and `media/readme/` the images on this page.

<details>
<summary>Notes on core order and theme colours</summary>

Node does not say which `os.cpus()` entry is which kind of core. On an Apple M2 Max (8 performance, 4 efficiency) under macOS 26, background-priority busy loops, which macOS keeps on efficiency cores, drove entries 0 to 3 to 100%, and eight normal-priority loops drove entries 4 to 11. So the efficiency cores come first.

Orca hands panel frames the user's theme as `--orca-*` variables and a `light` or `dark` class. The panel never sets those variables, so the theme always wins, and the design's colours are only fallbacks. The four health colours are the plugin's own, with light and dark variants, and an OK reading is drawn in the OK green: Orca sets `--orca-primary` to the theme's text colour, so a chart drawn in it would be plain white in a dark theme. The panel measures its colours against the theme's card and background, and the green of readings against the tracks that bars fill too. It switches to a stronger set when a tinted theme would leave the health colours below 4.5:1 or readings below 3:1, and where even that fails, draws readings in whichever colour stands out best.

</details>

## Licence

[MIT](LICENSE)
