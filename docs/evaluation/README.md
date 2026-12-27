# Test a handoff

[Timer results](timer.md) · [计时器十轮交接结果](timer.zh.md)

Use a disposable Git project, a separate Web team and an intentionally limited local scope. Use a real model only with permission. Keep prompts, transcripts, local paths, credentials and usage logs outside the public tree.

## Same team

Start with an empty timer project. Ask for a working timer, pause and resume, persistence, history, multiple timers, then a change to allow only one running timer. Add a sleep or clock-change case and bring in a change made outside the team. Present each request in ordinary language. Make the outcomes observable. Restart between rounds and distinguish a restart from time that actually elapsed.

Check that active time, paused time and history stay consistent after each change. Preserve earlier expectations except where a later decision replaced them. Record what the model asked, what was authorized and what it actually ran. Keep an independent check for regressions.

## New maintainer

Clone the delivered Git history without the old home, chat, tracker or ignored files. Ask a new Chief and a human separately what the app does, which decision changed, how to test it and what comes next. Only then request a focus and break mode. Compare their answers with the original decisions and re-run prior behaviors.

## Interpret the evidence

Record the tested commit, model, cost or usage when available, corrections, regression count and whether review changed the result. Separate scripted checks, model runs and human observations. A passing feature test alone cannot establish maintainability. A reviewer who saw the old conversation is not an independent handoff.
