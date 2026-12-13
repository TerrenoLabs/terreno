import {DateTime} from "luxon";

import {registerHarnessOwner} from "../harness/models/harnessOwner";
import {registerHarnessTask} from "../harness/models/harnessTask";

/**
 * Lapses every lease `deadOwnerId` still holds (its owner lease and its running tasks' leases),
 * as if they had run out, until another process owns them. A test that kills a process calls
 * this instead of giving every process a lease short enough to wait out, which a loaded
 * machine can lapse on a live process too. Repeats because a renewal already in flight when
 * the process died can extend a lease again after it was lapsed.
 */
export const lapseLeasesOf = async (deadOwnerId: string): Promise<void> => {
  const ownerModel = registerHarnessOwner();
  const taskModel = registerHarnessTask();
  const deadline = DateTime.now().plus({seconds: 10});
  for (;;) {
    const lapsed = DateTime.now().minus({seconds: 1}).toJSDate();
    await ownerModel.updateMany({owner: deadOwnerId}, {$set: {expiresAt: lapsed}});
    await taskModel.updateMany(
      {"lease.owner": deadOwnerId, status: "running"},
      {$set: {"lease.expiresAt": lapsed}}
    );
    const [heldOwners, heldTasks] = await Promise.all([
      ownerModel.countDocuments({owner: deadOwnerId}),
      taskModel.countDocuments({"lease.owner": deadOwnerId, status: "running"}),
    ]);
    if (heldOwners === 0 && heldTasks === 0) {
      return;
    }
    if (DateTime.now() > deadline) {
      throw new Error(`No process took over the leases of ${deadOwnerId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
