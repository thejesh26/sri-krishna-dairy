import { supabaseAdmin } from './db'
import { REFERRAL_COMPLETION_DAYS, REFERRAL_BONUS_AMOUNT } from './pricing'
import { sendReferralCompletedEmail } from './email'
import { notifyWalletCredited } from './whatsapp'

// Pays REFERRAL_BONUS_AMOUNT into both wallets once the referred customer has
// REFERRAL_COMPLETION_DAYS paid deliveries since the referral was made.
// Used by the nightly cron and the admin "Check & Activate Referrals" button.
// credit_wallet is idempotent on description, so running this twice can't pay twice.
export async function processPendingReferrals() {
  const { data: pendingReferrals, error } = await supabaseAdmin
    .from('referrals')
    .select('id, referrer_id, referred_id, created_at')
    .eq('status', 'pending')
  if (error) throw error

  let completed = 0
  let updated = 0
  for (const ref of pendingReferrals || []) {
    const { data: deliveredRows } = await supabaseAdmin
      .from('subscription_deliveries')
      .select('delivery_date')
      .eq('user_id', ref.referred_id)
      .eq('status', 'delivered')
      .gte('delivery_date', ref.created_at.slice(0, 10))
    const paidDeliveries = new Set((deliveredRows || []).map(r => r.delivery_date)).size

    if (paidDeliveries < REFERRAL_COMPLETION_DAYS) {
      await supabaseAdmin.from('referrals').update({ subscription_days_count: paidDeliveries }).eq('id', ref.id)
      updated++
      continue
    }

    const [{ data: referrerProf }, { data: referredProf }] = await Promise.all([
      supabaseAdmin.from('profiles').select('full_name, phone, email').eq('id', ref.referrer_id).single(),
      supabaseAdmin.from('profiles').select('full_name, phone, email').eq('id', ref.referred_id).single(),
    ])

    const credit = (userId) => supabaseAdmin.rpc('credit_wallet', {
      p_user_id: userId,
      p_amount: REFERRAL_BONUS_AMOUNT,
      p_description: `Referral bonus [referral ${ref.id}]`,
    })
    const [referrerCredit, referredCredit] = await Promise.all([credit(ref.referrer_id), credit(ref.referred_id)])
    if (referrerCredit.error || referredCredit.error) {
      console.error('[referrals] credit failed for referral', ref.id, referrerCredit.error?.message, referredCredit.error?.message)
      continue
    }

    await supabaseAdmin.from('referrals').update({
      status: 'completed',
      referral_activated_at: new Date().toISOString(),
      subscription_days_count: paidDeliveries,
    }).eq('id', ref.id)

    const referrerName = referrerProf?.full_name || 'Customer'
    const referredName = referredProf?.full_name || 'Customer'
    await Promise.allSettled([
      referrerProf?.email && sendReferralCompletedEmail({ to: referrerProf.email, name: referrerName, amount: REFERRAL_BONUS_AMOUNT, friendName: referredName }),
      referredProf?.email && sendReferralCompletedEmail({ to: referredProf.email, name: referredName, amount: REFERRAL_BONUS_AMOUNT, friendName: referrerName }),
      referrerProf?.phone && notifyWalletCredited(referrerProf.phone, referrerName, REFERRAL_BONUS_AMOUNT, referrerCredit.data),
      referredProf?.phone && notifyWalletCredited(referredProf.phone, referredName, REFERRAL_BONUS_AMOUNT, referredCredit.data),
    ])
    completed++
  }

  return { checked: (pendingReferrals || []).length, completed, updated }
}
