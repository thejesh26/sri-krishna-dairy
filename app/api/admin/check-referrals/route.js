import { NextResponse } from 'next/server'
import { requireAdmin } from '../../../lib/auth'
import { processPendingReferrals } from '../../../lib/referrals'

export async function POST(request) {
  try {
    const { error: authError } = await requireAdmin(request)
    if (authError) return authError

    const { checked, completed, updated } = await processPendingReferrals()
    return NextResponse.json({
      success: true,
      checked,
      activated: completed,
      updated,
      message: `Checked ${checked} referrals. Bonus paid: ${completed}, Updated counts: ${updated}.`,
    })
  } catch (err) {
    console.error('[check-referrals] Error:', err)
    return NextResponse.json({ error: 'Server error.' }, { status: 500 })
  }
}
