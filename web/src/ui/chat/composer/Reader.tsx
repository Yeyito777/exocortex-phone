/** Full-text reader sheet for long command results (/help, /system, /model listings). */
import { setReaderPresenter } from "../../../commands/run";
import { useApp } from "../../context";
import { openSheet } from "../../overlay/overlay";

function ReaderBody({ text }: { text: string }) {
  const app = useApp();
  return (
    <div>
      <div class="reader-actions">
        <button onClick={() => app.copy(text)}>Copy</button>
      </div>
      <pre class="reader-text">{text}</pre>
    </div>
  );
}

export function openReader(title: string, text: string): void {
  openSheet(() => <ReaderBody text={text} />, { title });
}

setReaderPresenter(openReader);
