# Intent: agent shells never use the operator's GitHub or git login

Issue: rfcclub/anima#1353

## Problem

Agent tool shells receive the server account's `HOME`, so `gh` and `git` inside them act with the operator's stored login. Work then shows the operator as its author, and checks that rely on who did something (approvals, reviews) can be satisfied by an agent.

## Outcome

An agent shell acts on GitHub as the agent's own App with read access, or as nobody. Writes go through `anima_github`.

## Out of scope

An operating-system boundary. A command that deliberately unsets the variables or reads credential files is not stopped by an environment.
