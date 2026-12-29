import { pageChannel } from "@/app/_lib/page-channel";

/** Review stop request on the type line and the dialog hydrate separately, so a click before the dialog listens waits this long. */
const requests = pageChannel({ holdMs: 5_000 });

/** Opens Stop contacting from elsewhere on the thread, such as Review stop request on the type line. */
export const openStopContacting = () => requests.send();

/** Listens for `openStopContacting`, and answers a request made while nothing listened. Returns the cleanup. */
export const onOpenStopContacting = (open: () => void) => requests.listen(open);
