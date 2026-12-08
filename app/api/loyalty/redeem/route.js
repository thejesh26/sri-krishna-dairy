import { NextResponse } from 'next/server'

// Loyalty points were retired in Dec 2026: balances were converted to wallet credit,
// streak rewards and referral bonuses now pay into the wallet directly.
export async function POST() {
  return NextResponse.json({ error: 'Loyalty points have been converted to wallet credit.' }, { status: 410 })
}
