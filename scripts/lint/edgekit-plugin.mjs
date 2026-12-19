/**
 * Local oxlint plugin holding Edgekit's architecture invariants.
 * Rules live in `scripts/lint/rules/` and are enabled in `.oxlintrc.json`.
 */
import noRawSqlInterpolation from './rules/no-raw-sql-interpolation.mjs'
import noRoleComparison from './rules/no-role-comparison.mjs'

export default {
  meta: { name: 'edgekit' },
  rules: {
    'no-raw-sql-interpolation': noRawSqlInterpolation,
    'no-role-comparison': noRoleComparison,
  },
}
