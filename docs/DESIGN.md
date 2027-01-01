# Design

Two interfaces share one identity: the public site in `site/` and the dashboard in `web/`. This page records what they are for and the decisions behind them.

## Who it is for

- **On call.** Was woken up by an alert and wants to know within a minute which service to look at.
- **Owner of a service.** Wants to know how it is doing, and whether a complaint is about this service or one behind it.
- **Developer.** Has one slow request and wants to see what it did.
- **Visitor of the site.** Should understand why the service that looks slow is often not the one that is.

## The idea

*Length is time, and orange is waiting.* Both rules hold everywhere, from the logo to the last chart.

- A bar is always as long as the thing took. The logo is three spans, one inside the other.
- Orange marks time that a request had to wait for: the critical path, and services whose requests slowed down. Nothing else is orange, apart from the one main action on a page. So a reader who follows the orange arrives at the cause.
- Errors are red and always come with a word or a second mark.

## Tokens

Defined in `web/styles/tokens.css`. The site imports that file.

| Role | Light | Dark |
|---|---|---|
| Page, surface, raised | `#F1F2F4` `#FFFFFF` `#FFFFFF` | `#101114` `#181A1E` `#202329` |
| Text, second text | `#15171C` `#535863` | `#F4F4F5` `#A7ACB7` |
| Waiting, as a fill and as text | `#FF7324` `#A84200` | `#FF7324` `#FF8A47` |
| Work that nobody waited for | `#C3C8D2` | `#434955` |
| Healthy, information, failed | `#0A7044` `#1B5CAE` `#B92525` | `#48D69C` `#64ABFF` `#FF7B7B` |

- **Services** have eight colours, given in the order of their names over a week, so a filter never repaints a chart. From the ninth on they are grey. The name always stands beside the colour.
- **Type:** Inter for words, Geist Mono for every number, time and statement, with figures of equal width.
- **Shape:** rules and rows instead of cards, corners of 3 px, 44 px targets on touch screens.
- **Motion:** 130 ms for controls, 220 ms for the interface, 300 ms for panels. Reduced motion shows stills.

## Site

| Page | Content |
|---|---|
| `/` | One recorded checkout to ride along with, the same checkout to slow down yourself, an incident to play back, the dashboard |
| `/measurements` | Detection, ingest and query times, and why percentiles must not be averaged |
| `/docs` | Installation |

![The site](images/site.png)

**One real request is the whole scene.** Every slab is one of its 24 spans, in the lane of its service, as long as it took. The camera follows the critical path. Early on, 40 ms fill the screen. Then the card is authorised, and the same scale runs for seven and a half seconds, with a gate for every second. At the end the camera turns to the side, and the same geometry becomes the waterfall that the dashboard shows.

**The experiment uses the code of the dashboard.** "Slow something down" calls `web/lib/critical.ts`. It is tested against the values that the server computed for two recorded requests.

**Everything was recorded** by `site/scripts/record.py` from the demo shop: both requests, 1,845 checkouts of one incident, and the ranking that came with its alert. The site says that traffic and faults are generated.

**Below it, three more things to touch or watch.** The same checkout lies as 24 bars on a stepped bench, and one of them can be pulled longer. The incident is a field of 1,845 needles, one for each checkout and as high as it took, so the slowdown rises like a wall. The picture of the dashboard falls into place in rows, each a little later than the one above, like the spans of a request.

The scenes load after the text, pause when hidden, and lower their resolution if frames take too long. Without WebGL or without a graphics card a flat picture or a chart takes their place. With reduced motion they stand still. There are no model files.

## Dashboard

All 3D pictures of both interfaces share `web/lib/solid/`: one instanced bar with rounded edges, one stage that stops drawing when nothing moves, and one function that fits the camera to the content. three.js is loaded only by the pages that need it. The names over a picture are HTML. On the map they are buttons, so it works by keyboard. The other pictures repeat what the rows below them say, so nobody has to use them. Without WebGL the map is drawn flat, and the other two are left out.

| Group | Pages |
|---|---|
| Watch | Overview, Service map, Dashboards |
| Explore | Services, Traces, Logs, Metrics, Databases, Infrastructure |
| Solve | Alerts, Incidents, Compare, Errors |
| Set up | Integrations, Settings |

`Cmd K` finds pages, services, endpoints and trace IDs. `G` and a letter jumps to a page. Every view has its own URL.

**One strip of time rules all pages.** It shows traffic, errors and past alerts, with a window over it. The window can be dragged, stretched, followed live or played back at up to 300 times the speed, and every page shows the same period.

![Overview](images/overview.png)

**The overview says what is wrong in a sentence.** Below it, all services stand behind each other on one floor of time, so a slowdown that spreads can be seen as a shape. The rows under that landscape hold the same bars with their numbers, and both follow the same pointer.

**The waterfall answers three questions.** What did the request wait for: orange, or only those rows. What happened when: a ride through it, with its log lines pinned to the axis. What would help: a slider in the panel shows how long the request would have taken if one span had been shorter.

**Above the rows, the request is a small city.** Every service has a lane, every span is a slab as long as it took, and the orange line runs over the slabs that the request waited for. It turns by dragging, shares the chosen span and the playback with the rows, and can be put away with one button. The choice is remembered.

![Trace waterfall](images/trace.png)

**An alert comes with its explanation.** The mean request before and now stand below each other at one scale, then the services that account for the difference.

![Alert](images/alert.png)

**Slow calls look slow on the map.** The services are blocks on a table, higher with more requests. A mark takes as long to cross an edge as the median call, slowed down 20 times.

![Service map](images/map.png)

**Dashboards are built from nine kinds of panels** by dragging or with buttons, with undo until they are saved. They are stored on the server, so others see them too.

![A dashboard](images/dashboard.png)

**A comparison without enough requests shows no shares.** The page says how many are missing.

## Narrow screens

Below 960 px the navigation moves into a drawer, and the panel of the waterfall lies over it. On a phone, tables drop the columns that the detail repeats, the names of spans stand above their bars, and the strip keeps its full width. On the site the text moves below the scene.

## Checks

`npm run check` in `web/` needs a running demo after its first incident. It opens 40 views at 11 sizes, applies the WCAG 2.2 AA rules of axe in both themes and on a phone, and carries out 25 tasks. `npm run check` in `site/` does the same for its three pages. Neither replaces a test with a screen reader, which has not been done. Only Chromium was used.
