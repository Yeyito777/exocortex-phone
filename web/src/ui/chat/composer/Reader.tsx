/** Long command results open the shared full-text reader (ui/ops/common.tsx). */
import { setReaderPresenter } from "../../../commands/run";
import { openReader } from "../../ops/common";

export { openReader };

setReaderPresenter(openReader);
