# Local chat layout

These previews render the desktop HTML and CSS in Chromium with a fictional project and room. They contain no real project or conversation data.

## Default window · 1000 × 720

![Local chat beside recent work and collaboration tools](wide.png)

Project selection stays in the header. Recent work, session search, checkout history and rooms share a scrollable panel so that long results do not push the chat or message composer down. The composer keeps the selected agent, model and file permissions together.

## Minimum window · 640 × 480

![Compact local chat with project tools collapsed](compact.png)

Below 940 pixels wide, Project tools starts closed. Open it with the disclosure or either chat shortcut. Resizing preserves the chosen state. The open panel sits beside the conversation above the composer. Short windows omit the decorative illustration.

## Interaction checks

- With no trusted project, Find a session focuses the project instructions. With a trusted project it focuses the search field without submitting a search.
- Collaboration rooms focuses the room picker, the room name field if no rooms exist, or the heading when both controls are locked. It never creates a room.
- A collapsed panel still indicates a checkout warning. Opening the panel exposes the full status.
- Check that Markdown preview, permission changes and long project names do not create horizontal scrolling. On short windows, the composer scrolls internally when expanded.
