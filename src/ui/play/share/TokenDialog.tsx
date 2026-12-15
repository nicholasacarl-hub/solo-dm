/**
 * "Update your GitHub token" (C4): opens at the table from the token, noRepo and access rows. It saves the token for
 * the shared campaign's repository as Join does once its lookup works, then runs Join's repository check: when that
 * passes, the table polls at once and the row clears on that tick.
 */
import { useEffect, useId, useState } from 'react';
import { pollSoon } from '@/state/shareStore';
import { useSettings } from '@/state/settingsStore';
import { testSharedRepo } from '@/storage';
import { Button, Dialog } from '@/ui/components/ui';
import { repoSwitchFrom, RepoSwitchNote, SharedTokenField } from '@/ui/shell/share/TokenField';

export function TokenDialog({
  repo,
  open,
  onClose,
}: {
  /** The shared campaign's repository (its share record's owner and repo). */
  repo: { owner: string; repo: string };
  open: boolean;
  onClose: () => void;
}) {
  const id = useId();
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sharedRepo = useSettings((s) => s.sharedRepo);
  // Read while open: Settings hold another repository that a shared campaign here uses.
  const switchFrom = open ? repoSwitchFrom(repo, sharedRepo) : null;

  // Each opening starts empty.
  useEffect(() => {
    if (!open) return;
    setToken('');
    setError(null);
  }, [open]);

  const save = async () => {
    const value = { owner: repo.owner, repo: repo.repo, token: token.trim() };
    if (!value.token || saving) return;
    setSaving(true);
    setError(null);
    try {
      useSettings.getState().setSharedRepo(value);
      const checked = await testSharedRepo(value);
      if (checked.ok) {
        onClose();
        pollSoon();
      } else {
        setError(checked.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      dismissible={!saving}
      title="Update your GitHub token"
      description={`Repository: ${repo.owner}/${repo.repo}`}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={saving} disabled={!token.trim()} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <SharedTokenField id={`${id}-token`} owner={repo.owner} repo={repo.repo} value={token} onChange={setToken} disabled={saving} />
        {switchFrom && <RepoSwitchNote from={switchFrom} to={repo} verb="Saving" />}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
