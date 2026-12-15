---
name: visualize
description: "Create visualizations and interactive tools directly in conversation. Proactively use this skill to explain how something works, explore questions like 'what happens when' or 'what changes', help users understand a process, compare options, or inspect data. Create simulations, calculators, charts, graphs, diagrams, and interface previews."
---

# Visualize

## When to use

- Proactively create interactive visuals when they materially improve understanding. The user does not need to explicitly request a visualization.
- Prefer interactive visuals for explaining mechanisms, exploring cause and effect, comparing scenarios, and experimenting with adjustable parameters.
- Use plain text for simple explanations, Markdown tables for exact lookups, and Mermaid for static labeled nodes and edges.
- Do not create inline visuals merely because a coding task involves charts, data, or interactive components.

## Creating a view

Use the smallest interactive view that helps the user explore a relationship, inspect data, or try a control.

1. After checking the facts, call `show_widget` once per independent card in reading order. Write `text_before` first, then a short `title`, then the fragment directly in `widget_code`. Only create a separate HTML file if the user asks for one.
2. Stream the actual answer in order. Put the opening Markdown in the first card's `text_before`, and the explanation between cards in the next card's `text_before`. Include any requested story, headings or rules there. Omit this field for a standalone visual. Never use progress reports in place of answer prose.
3. Use shared layout classes and show a usable default view in literal markup. Give icons explicit width and height. Put essential scoped sizing and layout styles before the first group that depends on them. Append scripts last.
4. Scope selectors to a unique root. Show one selected view and embed its data. Scripts take over once the tool succeeds.
5. Each `::visualize{id="…"}` reference includes the card's preceding Markdown. In the final answer copy each successful reference exactly once in call order, on its own line outside code, then add any closing prose. Do not repeat `text_before`. Use only IDs returned in this turn. Never invent an ID or use a path.

## Default layout

For a self-contained chart, simulator, or interactive diagram, start with one `.viz-panel`. It supplies a responsive surface, padding, and spacing. Put the main visual or result first after the heading. Keep supporting text close to what it describes. Avoid nested cards, duplicate titles, decorative badges, and extra toolbars. Leave small inline figures and custom interface previews unframed.

- Use `.viz-header` for a title and an optional action or view selector. Group a short `h2` and any necessary context (`p.text-small.text-muted`) in one child. The second child wraps below it on small screens.
- For two to four short, mutually exclusive views, use `<div class="nav nav-pills" role="group" aria-label="…">` with `button.nav-link` children. Update `aria-pressed` on every button when switching. Use `select.form-select` for longer lists.
- Give a simulator one clear result (`output.viz-stat-value`) with its unit. Group controls below it in `.viz-controls`. Put the current value beside each label. Show the initial state in markup, then update it on input. Localize the labels, adapt this structure and append the handler.

```html
<section id="batch" class="viz-panel">
  <h2>Processing time for 48 tasks</h2>
  <output class="viz-stat-value" aria-live="polite">144 s</output>
  <div class="viz-controls">
    <label class="form-label">Parallel tasks<span class="tabular-nums">4</span>
      <input class="form-range" type="range" min="1" max="12" value="4">
    </label>
    <label class="form-label">Time per task<span class="tabular-nums">12 s</span>
      <input class="form-range" type="range" min="1" max="20" value="12">
    </label>
  </div>
</section>
```

## Runtime styles

### Color

- In each color pair, the base token is a surface and its `-foreground` token is the content on that surface. `--muted` is a surface fill; use `--muted-foreground` for secondary text.
- Make every fill, stroke, text, border, shadow, chart, and canvas color theme-aware. Never hardcode light or dark palettes such as white panels, off-white backgrounds, black text, slate strokes, or Tailwind color literals.
- Use `.text-muted` for context on the default surface. Check contrast on custom fills and selected controls.
- Available theme variables include `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--destructive`, `--border`, `--input`, `--ring`, `--blue`, `--orange`, `--green`, `--red`, `--purple`, and `--yellow`. Use `currentColor` inside SVG.
- Never add decorative borders, outlines, or strokes to progress tracks, meters, bars, stacked segments, or other filled quantitative marks. Use a subtle neutral or translucent track and distinguish marks with fill, contrast, spacing, or opacity.
- Use `--viz-series-1` for one measure or active state. Use `--viz-series-2` through `--viz-series-6` only for important persistent category, series, or status identity; never give every peer a different color by default.
  - For categorical tiles or nodes, prefer a soft low-opacity series fill with a neutral or transparent border; never color every outline.
  - Keep mappings stable and pair color with labels, shapes, or line styles.
  - Secondary series colors are theme-derived; never assume hues or use them decoratively.
- Apply each category color consistently to its marks and legend. Keep large-area fills subtle.
- Use series colors only for chart lines, marks, and legend swatches. Keep values, axis text, and direct labels in `--foreground` or `--muted-foreground`.
- Keep chart grids and inactive structure thin and neutral. Use 1-2px neutral structural paths; never thicken, dash, or double-stroke the whole structure.
- Use `.btn` for actions, `.btn.btn-sm` for compact secondary actions, and `.btn.btn-primary` for the single most important action when needed. The runtime styles pressed buttons, highlighted diagram nodes and neutral view selectors from `aria-pressed`.

### Typography

- Scale type with `--font-size-base`. Use normal text by default and `.text-small` only for secondary annotations; at the default scale these are 14px and 12px. Never make supporting text smaller than 11px.
- `h1`, `h2`, and `h3` are available; use one concise visible heading for a self-contained chart or graph, with short panel headings only when needed. Do not restate the prompt or add a redundant title to other visualizations.
- Let the shared classes set weight, size and line height. Reserve `.viz-stat-value` for the main result.
- Use `.tabular-nums` on changing or aligned numbers. Avoid it for editorial or decorative numerals.

## Composition

### Interactive explainer or simulation

- Give the selected view the available space. Show details for the selected item near the visual.
- Use the shared `.btn`, `.form-control`, `.form-select`, and `.form-range` styles for controls. Scope fragment CSS to layout and content-specific graphics. The tool title labels the frame for accessibility. Include a visible heading in the fragment when readers need it.
- For a small converter or bill splitter, use a left-aligned `<section class="viz-panel" style="max-inline-size:28rem">`. Put labeled inputs in a `.viz-grid` and the live result just below. This gives short numbers a comfortable line length and stacks the fields on narrow screens. Use the available width for diagrams and charts.
- Crop empty space and fit the available inline width. For step-throughs, add only requested step controls and update one current visual; never add parameter controls, formulas, metric cards, or side-by-side steps unless asked.

- For switchable views, show one selected panel from the first HTML chunk. Use native `hidden` on the other panels and toggle it when the selection changes.
- In a module or process diagram, emit the first node, its connector, and its neighbor together near the start. Use an inline arrow between HTML nodes or an SVG line with initial coordinates. Scripts can refine the layout after the call succeeds.
- Use `.btn.viz-tile` for nodes with wrapping labels, center arrows in the gaps, and reflow the chain vertically when its labels no longer fit. Set `aria-pressed` on the selected node. Keep view selector buttons content-width.

### Four-function calculator

- Use the shared keypad layout below. The display and keys share one compact width. The editable expression sits above a larger right-aligned result. Give both accessible names, keep a value visible from the initial markup, and use the display itself for feedback. The runtime supplies spacing, type sizes, focus styles, and light/dark colors.

```html
<section id="…" class="viz-calculator" aria-label="Calculator">
  <div class="viz-calculator-display">
    <input class="form-control" aria-label="Expression" placeholder="0">
    <output aria-label="Result" aria-live="polite">0</output>
  </div>
  <div class="viz-calculator-keys">
    <!-- Author all four columns of native buttons here, including the first row. -->
  </div>
</section>
```

- Localize labels. The keypad already has a card surface. Keep the result on one line, use scientific notation for extreme values, and retain full precision for subsequent calculations. Use `.btn.btn-block` for digits, add `.btn-secondary` for operators and `.btn-primary` for equals. Keep any keyboard hint in one place. Use this layout for keypads; a loan or compound-interest calculator with sliders needs a different layout.

### Graphs and plots

- Use D3 for data-rich Cartesian or statistical plots and handwritten SVG for simple, directly labeled values. Keep diagrams, simulations, and maps under their existing guidance. Load the bundled version on demand with `<script src="zpi-widget://runtime/d3-7.9.0.min.js"></script>` before using `d3`.
- For a single curve, put the initial path and its endpoint value in the first SVG. Update that same path after the call succeeds. Prefer light horizontal grid lines and direct labels. A subtle fade to transparent can show area down to a meaningful zero baseline.
- Give the figure a concise visible title. Render each Cartesian subplot in its own responsive SVG with a matching `viewBox`, and visible `text.axis-title[data-axis="x"]` and `text.axis-title[data-axis="y"]` showing quantities and units.
- Measure the plot inside the panel, set its SVG `viewBox` to match, and reserve space for y labels. Observe the container with `ResizeObserver` and schedule a redraw on the next animation frame only when the width changes. Never scale down a fixed-width `viewBox`.
- Derive domains from the observations, uncertainty, and references. For a zero-based amount axis, use `d3.scaleLinear().domain([0, max]).nice(5)` and draw the ticks returned by the scale. Let the tick count vary so moving a slider one step keeps nearby values at a comparable scale. Inset ranges for marker radii and keep paths inside the plot frame.
- After every draw, measure tick, axis, and value-label bounds together. Leave 4px between labels, anchor edge labels inward, and remove optional annotations first. At 360px, show at most four x ticks and stack panels.
- Prefer `--viz-series-1` through `--viz-series-6` for chart series; use `--foreground` and `--border` for neutrals, cycle the six series tokens when more are needed, and never use literal or fallback colors. Use `--muted-foreground` for ticks and `--foreground` for important labels. Use 12px SVG text and keep it above 11 screen pixels. Stack subplots when their labels no longer fit.
- Keep observations, trends, and important values visible. Use bands for dense uncertainty and whiskers for isolated estimates.
- Use one wrapping `.viz-legend` for multiple series. Each child gets its own swatch from `--series`, e.g. `<button type="button" style="--series:var(--viz-series-2)" aria-pressed="true">…</button>`. Toggle its pressed state, series, markers and tooltip row together. Use spans for static entries.
- Share one root-relative, pointer-transparent `<div class="tooltip" role="tooltip">` using `--popover` and `--popover-foreground`. In each multi-series SVG, give the full-plot overlay both `data-chart-hit` and `data-chart-hover-overlay="cross-series"`. Keep the `data-chart-hover-guide` at the exact cursor x, interpolate every visible series there, and show one aligned `data-chart-hover-marker` and tooltip row per visible series; never snap the guide to a nearby sample. Let touch users pin the same cross-series details without requiring hover.
- Find ordered observations with `d3.bisector(d => d.x).center(values, x)`; never pass an accessor to `d3.bisectCenter`.
- Give isolated marks transparent `data-chart-hit` targets at least 32 screen pixels across on fine pointers and about 44px on coarse pointers; use one nearest-point overlay for dense scatter.
- For named numeric data and one-off analyses, start with the plot. Put values and takeaways on its marks, axes, or annotations. Skip extra KPI rows, controls and nested panels unless requested.
- For sequences or parallel work, use aligned lanes on one time axis. Encode phase and resource in the marks; annotate totals, waits, and bottlenecks on the axis or lanes, not above the plot.
- For distributions or multi-metric comparisons, use shared-scale facets or small multiples. Render every requested dimension simultaneously; never hide one behind a toggle.

## Layout and accessibility

- Use semantic HTML, keyboard-accessible controls, and concise labels.
- Use `aria-live="polite"` for dynamic results, selections, and simulator updates. Use `role="alert"` for validation errors. Do not announce every hover or animation frame.
- Keep the page background transparent outside the content. Design for an inline width of up to 736px. Support widths down to 320px. Stack side-by-side content when it no longer fits.
- At every supported width, text, controls, cards, toolbars, and dynamic content must fit without overlap or clipping. Reflow by stacking or wrapping; use `.table-responsive` only when table columns cannot fit. The host sizes the frame to its content, so avoid fixed outer widths, other horizontal overflow, internal scrolling, `position: fixed`, and viewport-height layouts.
- Size every SVG from its actual container. At narrow widths, reduce ticks, declutter annotations, and keep visible text at least 11 screen pixels; never shrink a fixed-width `viewBox`.
- Keep native tab order; never add `tabindex`.
- Use native `button`, `input`, `select`, and `textarea` elements with matching utilities; never recreate controls.
- For sources and other external destinations, use `<a href="https://…">` with the verified absolute URL and a descriptive label. ZPI opens it on user activation after the call succeeds. Use `#fragment` for links within the card.
- Keep browser or utility focus styles; never override them.
- On coarse pointers, provide non-overlapping effective targets about 44px by 44px without breaking 320px layouts; visible icons and marks may stay small. Keep fine-pointer controls compact, and let shared utilities own touch sizing and at least 16px editable-field text.
- Keep essential content and actions available without hover.
