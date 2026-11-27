import { turnLeftFacing, turnRightFacing, type Facing } from "./pathfinding";

/** A turn is non-idempotent. Dispatch once and commit only an acknowledged heading. */
export async function executeTurn(
  facing: Facing,
  direction: "left" | "right",
  dispatch: (method: "turtle.turnLeft" | "turtle.turnRight") => Promise<unknown[]>,
  commit: (heading: Facing) => void,
): Promise<Facing> {
  const right = direction === "right";
  const [ok] = await dispatch(right ? "turtle.turnRight" : "turtle.turnLeft");
  if (ok !== true) throw new Error("Turtle turn was not confirmed");
  const heading = right ? turnRightFacing(facing) : turnLeftFacing(facing);
  commit(heading);
  return heading;
}
