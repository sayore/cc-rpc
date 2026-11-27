import { expect, test } from "bun:test";
import { executeTurn } from "../gateway/turtle-turn";

test("partial half-turn retains the first confirmed heading", async () => {
  const headings: string[] = [];
  const commit = (heading: string) => { headings.push(heading); };
  const east = await executeTurn("north", "right", async () => [true], commit);
  await expect(executeTurn(east, "right", async () => [false], commit)).rejects.toThrow();
  expect(headings).toEqual(["east"]);
});

test("a lost turn reply neither retries nor commits", async () => {
  const events: string[] = [];
  await expect(executeTurn("north", "left", async method => {
    events.push(method);
    throw new Error("request timeout");
  }, heading => events.push(heading))).rejects.toThrow("request timeout");
  expect(events).toEqual(["turtle.turnLeft"]);
});
