import { useState } from 'react';
import { exportPasswords, openExportWith } from '../../session/passwords.js';
import { registerDialog } from '../dialogs/DialogHost.jsx';
import { Modal } from '../dialogs/Modal.jsx';
import { FormError, PasswordInput } from '../common/Fields.jsx';

const WRONG = 'That master password is not correct.';

/** ⋯ → Export passwords…: protected with the master password (the default) or plain text. */
function ExportDialog({ props, close }) {
  const { count, demoPassword } = props;
  const [protect, setProtect] = useState(true);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [caps, setCaps] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    const problem = await exportPasswords({ protect, password });
    if (!problem) return close(true);
    setBusy(false);
    setError(problem);
  };
  const wrong = error === WRONG;
  return (
    <Modal onDismiss={() => close(null)} className="dialog dialog-sm export-dialog" labelledBy="export-title" busy={busy}>
      <div className="dialog-body">
        <h2 id="export-title">Export passwords</h2>
        <p className="panel-text">{count === 1 ? 'The one item in this vault, with its password and notes.' : `All ${count} items in this vault, with their passwords and notes.`}</p>
        <div className="local-where-choice" role="radiogroup" aria-label="How to export">
          <label className="local-option">
            <input type="radio" name="export-as" value="protected" checked={protect} disabled={busy} onChange={() => setProtect(true)} />
            <span>
              <strong>Protected with your master password</strong>
              <small>An encrypted .sbox file. It opens with your master password, also in another Secure Box vault. Encrypt &amp; decrypt can turn it back into a CSV.</small>
            </span>
          </label>
          <label className="local-option is-danger">
            <input type="radio" name="export-as" value="plain" checked={!protect} disabled={busy} onChange={() => setProtect(false)} />
            <span>
              <strong>Plain text (.csv)</strong>
              <small>Not encrypted: anyone who gets the file can read every password. For moving to another password manager. Delete it once you’re done.</small>
            </span>
          </label>
        </div>
        <PasswordInput
          id="export-password"
          label="Your master password"
          value={password}
          onChange={(value) => {
            setPassword(value);
            if (error) setError('');
          }}
          onEnter={submit}
          onCaps={setCaps}
          hint={protect ? 'To confirm it’s you. It locks the file too.' : 'To confirm it’s you.'}
          invalid={wrong}
          autoFocus
        />
        {demoPassword ? (
          <p className="panel-hint">
            Demo master password: <span className="mono">{demoPassword}</span>
          </p>
        ) : null}
        <FormError error={error} code={wrong ? 'wrong-password' : ''} caps={caps} value={password} />
      </div>
      <div className="dialog-foot">
        <button type="button" className="btn btn-ghost" onClick={() => close(null)} disabled={busy}>
          Cancel
        </button>
        <button type="button" className={`btn btn-primary${busy ? ' is-busy' : ''}`} disabled={busy} onClick={submit}>
          <span className="btn-spinner" aria-hidden="true" />
          <span>Export</span>
        </button>
      </div>
    </Modal>
  );
}

/**
 * Importing passwords exported from another vault: they open with the master password that vault
 * had when they were exported. Resolves with the items, or null.
 */
function OpenExportDialog({ props, close }) {
  const { name, file, box } = props;
  const [secret, setSecret] = useState('');
  const [problem, setProblem] = useState(null); // { message, code }
  const [caps, setCaps] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    if (!secret) return setProblem({ message: 'Enter that vault’s master password.', code: '' });
    setBusy(true);
    setProblem(null);
    try {
      close(await openExportWith(file, box, secret));
    } catch (err) {
      setProblem({ message: err?.message || String(err), code: err?.code || '' });
      setBusy(false);
    }
  };
  const wrong = problem?.code === 'wrong-password';
  return (
    <Modal onDismiss={() => close(null)} className="dialog dialog-sm export-dialog" labelledBy="open-export-title" busy={busy}>
      <div className="dialog-body">
        <h2 id="open-export-title">Import passwords</h2>
        <p className="panel-text">“{name}” was exported from another vault. It opens with the master password that vault had when it was exported.</p>
        <PasswordInput
          id="open-export-password"
          label="That vault’s master password"
          value={secret}
          onChange={(value) => {
            setSecret(value);
            if (problem) setProblem(null);
          }}
          onEnter={submit}
          onCaps={setCaps}
          invalid={wrong}
          autoFocus
        />
        <FormError error={problem?.message} code={wrong ? 'wrong-password' : ''} caps={caps} value={secret} />
      </div>
      <div className="dialog-foot">
        <button type="button" className="btn btn-ghost" onClick={() => close(null)} disabled={busy}>
          Cancel
        </button>
        <button type="button" className={`btn btn-primary${busy ? ' is-busy' : ''}`} disabled={busy} onClick={submit}>
          <span className="btn-spinner" aria-hidden="true" />
          <span>Continue</span>
        </button>
      </div>
    </Modal>
  );
}

registerDialog('exportPasswords', ExportDialog);
registerDialog('openExport', OpenExportDialog);
