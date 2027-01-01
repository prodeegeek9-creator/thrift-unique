// Thrown by a job (lib/jobs.js) that trying again can't help: the listing was
// taken down, the store was suspended.
export class GiveUp extends Error {}
