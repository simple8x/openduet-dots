"""Exercise the actual unittest runner, not just a hand-written log string."""
import io
import unittest

from tests.ci_summary import passed_count


def run(*cases):
    output = io.StringIO()
    result = unittest.TextTestRunner(stream=output, verbosity=2).run(unittest.TestSuite(cases))
    return result, output.getvalue()


class TestCISummary(unittest.TestCase):
    def passing_case(self):
        return unittest.FunctionTestCase(lambda: None)

    def test_real_single_and_plural_runs_pass(self):
        for expected in (1, 2):
            result, log = run(*(self.passing_case() for _ in range(expected)))
            self.assertTrue(result.wasSuccessful())
            self.assertEqual(result.testsRun, expected)
            self.assertEqual(passed_count(log), expected)

    def test_zero_tests_even_with_ok_is_rejected(self):
        result, log = run()
        self.assertTrue(result.wasSuccessful())
        self.assertEqual(result.testsRun, 0)
        with self.assertRaisesRegex(ValueError, "ran no tests"):
            passed_count(log)

    def test_skip_even_with_successful_exit_is_rejected(self):
        def skipped():
            raise unittest.SkipTest("intentional fixture skip")
        result, log = run(unittest.FunctionTestCase(skipped))
        self.assertTrue(result.wasSuccessful())
        self.assertEqual(len(result.skipped), 1)
        with self.assertRaisesRegex(ValueError, "plain OK"):
            passed_count(log)

    def test_expected_failure_even_with_successful_exit_is_rejected(self):
        class ExpectedFailure(unittest.TestCase):
            @unittest.expectedFailure
            def test_failure(self):
                self.fail("intentional fixture failure")
        result, log = run(ExpectedFailure("test_failure"))
        self.assertTrue(result.wasSuccessful())
        self.assertEqual(len(result.expectedFailures), 1)
        with self.assertRaisesRegex(ValueError, "plain OK"):
            passed_count(log)

    def test_real_failure_and_error_are_rejected(self):
        def failing():
            self.fail("intentional fixture failure")
        def error():
            raise RuntimeError("intentional fixture error")
        result, log = run(unittest.FunctionTestCase(failing), unittest.FunctionTestCase(error))
        self.assertFalse(result.wasSuccessful())
        self.assertEqual(len(result.failures), 1)
        self.assertEqual(len(result.errors), 1)
        with self.assertRaises(ValueError):
            passed_count(log)

    def test_malformed_missing_duplicate_and_inconsistent_summaries(self):
        _, good = run(self.passing_case())
        for text in (
            "", "Ran 1 test in 0.000s\n\nOK\n",
            good + good,
            good.replace("Ran 1 test ", "Ran 1 tests "),
            good.replace("Ran 1 test ", "Ran 2 test "),
            good.replace("\nOK\n", "\nOK (skipped=1)\n"),
            good + "\nFAIL: bad\n",
        ):
            with self.subTest(text=text), self.assertRaises(ValueError):
                passed_count(text)
