from pathlib import Path
import subprocess
import tempfile
import unittest

from checkout import git, publish, push, snapshot, validate


class CheckoutTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.stage = self.root / "stage"
        self.stage.mkdir()
        self.site = self.root / "site"
        self.site.mkdir()
        self.page = self.site / "index.html"
        self.page.write_text("initial\n")
        (self.site / "old.css").write_text("obsolete")
        (self.site / ".env.production").write_text("not for export")
        (self.root / "another-client").write_text("separate")
        git(self.root, "init", "-q", "-b", "main")
        git(self.root, "add", ".")
        git(self.root, "commit", "-qm", "Initial")

    def changes(self, path="site/index.html", symlink=False):
        snapshot(self.root, self.stage, ["site"])
        self.assertFalse((self.stage / "another-client").exists())
        self.assertFalse((self.stage / "site/.env.production").exists())
        file = self.stage / path
        if symlink:
            file.symlink_to("../another-client")
        else:
            file.write_text("edited\n")
        (self.stage / "site/old.css").unlink()
        (self.stage / "site/icon.png").write_bytes(bytes(range(256)))
        git(self.stage, "add", "-A")
        patch = git(self.stage, "diff", "--cached", "--binary")
        git(self.stage, "reset", "-q", "--hard")
        return patch

    def test_dirty_worktree(self):
        self.page.write_text("in progress\n")
        (self.site / "new").write_text("new")
        raw = self.changes()
        self.assertEqual((self.stage / "site/new").read_text(), "new")
        patch = validate(self.root, self.stage, ["site"], raw)
        git(self.root, "apply", "-", data=patch)
        self.assertEqual(self.page.read_text(), "edited\n")
        self.assertEqual(git(self.root, "diff", "--cached"), b"")
        self.assertFalse((self.site / "old.css").exists())

    def test_conflicting_edit(self):
        raw = self.changes()
        self.page.write_text("local update")
        with self.assertRaisesRegex(ValueError, "Local conflict"):
            validate(self.root, self.stage, ["site"], raw)
        self.assertEqual(self.page.read_text(), "local update")

    def test_reject_out_of_scope(self):
        with self.assertRaisesRegex(ValueError, "outside"):
            validate(self.root, self.stage, ["site"], self.changes("another-client"))

    def test_reject_link(self):
        with self.assertRaisesRegex(ValueError, "symlink"):
            validate(self.root, self.stage, ["site"], self.changes("site/link", True))

    def test_create_only_push(self):
        patch = validate(self.root, self.stage, ["site"], self.changes())
        remote = self.root / "origin.git"
        git(self.root, "init", "--bare", "-q", str(remote))
        git(self.root, "remote", "add", "origin", str(remote))
        commit = publish(self.root, self.stage, patch, "review")
        push(self.root, "review", commit)
        self.assertEqual(git(remote, "show", "review:site/icon.png"), bytes(range(256)))
        self.assertEqual(self.page.read_text(), "initial\n")
        with self.assertRaises(subprocess.CalledProcessError):
            push(self.root, "review", "HEAD")
        self.assertEqual(git(remote, "rev-parse", "review").decode().strip(), commit)
