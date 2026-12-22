"""Run the transport tests with fresh temporary credentials and no mail accounts."""
import os
import sys
import tempfile
from pathlib import Path
import unittest

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        os.environ["LOCALAPPDATA"]=directory
        from profiles import initialize
        initialize()
        tests=unittest.defaultTestLoader.discover(str(Path(__file__).resolve().parent))
        result=unittest.TextTestRunner().run(tests)
        sys.exit(0 if result.wasSuccessful() else 1)
