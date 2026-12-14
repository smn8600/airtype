# Airtype

Type on one computer. A nearby computer reads it from the sound.

Airtype turns each ASCII character into a short audible frame and plays it through the speakers. The other computer runs this same page, listens with its microphone, and appends the characters as they arrive. Backspace is sent too, so corrections travel with the typing.

The page is static. Both machines open the same URL. Nothing is uploaded; the message only exists as sound in the room. Anyone who can hear it can decode it with this page.

## Two computers

1. Open the page on both machines.
2. On the listener, press **Listen** and allow the microphone. Leave receive source on **Microphone**.
3. On the sender, click the left box, turn the speakers up, and type.

Put them a few feet apart in a reasonably quiet room, with the listener's mic aimed at the sender's speakers. If letters drop out, lower the volume until the clipping warning disappears, then move the computers a little closer.

Browser noise cancellation and echo cancellation are requested off. Those filters strip the tones.

**This computer** decodes the sender's own audio digitally, without a microphone. Use it to confirm the page works. Turn it off for the two-computer link, or the listener is the only place text should appear.

Typing faster than about three characters a second queues up and plays in order.

## Run it here

Docker Desktop:

```bash
docker compose up
```

Then open http://127.0.0.1:4173

The modem checks itself when the page loads. A fuller channel test (noise, echo, a missing frequency band, and a sample-rate change) runs with:

```bash
docker compose run --rm --no-deps airtype node test/modem.test.js
```

## Hosted copy

Render serves this as a static site over HTTPS, which is what `getUserMedia` requires outside localhost. `render.yaml` is the blueprint: no build, publish the repo root.

Microphone access still needs a user gesture, so the listener has to press **Listen** and approve the prompt.
