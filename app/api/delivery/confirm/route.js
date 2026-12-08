import { NextResponse } from 'next/server'
import { supabaseAdmin } from '../../../lib/db'
import { requireDelivery } from '../../../lib/auth'
import { calcDailyAmount, getISTDate, getScheduledQuantity, STREAK_REWARD_DAYS, STREAK_REWARD_AMOUNT } from '../../../lib/pricing'
import { createAdminNotification } from '../../../lib/notify'
import { sendDeliveryConfirmed, notifyCodUpsell, sendLowBalanceAlert, sendWhatsAppMessage, sendWhatsAppToAdmin, notifySubscriptionStopped, notifyAdmin, notifyTrialEnded, notifyWalletCredited } from '../../../lib/whatsapp'
import { sendLowBalanceEmail, sendOrderConfirmationEmail, sendEmail } from '../../../lib/email'

const SUPABASE_STORAGE_HOST = process.env.NEXT_PUBLIC_SUPABASE_URL
  ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname
  : null

function validatePhotoUrl(url) {
  if (!url) return null
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return null
    if (!SUPABASE_STORAGE_HOST || !u.hostname.endsWith(SUPABASE_STORAGE_HOST)) return null
    return url
  } catch { return null }
}

function redactPhone(phone) {
  if (!phone) return '[no phone]'
  const s = String(phone)
  return s.length >= 4 ? `****${s.slice(-4)}` : '****'
}

/**
 * POST /api/delivery/confirm
 * Body: { order_id?, subscription_id?, delivery_date, type: 'order' | 'subscription' }
 * Caller must be is_delivery or is_admin.
 */
export async function POST(request) {
  try {
    const { user, error: authError, isAdmin } = await requireDelivery(request)
    if (authError) return authError

    const { type, order_id, subscription_id, delivery_date, bottles_returned, not_delivered, photo_url, addon_id } = await request.json()
    const deliveredAt = new Date().toISOString()
    const deliveredBy = user.id
    const safePhotoUrl = validatePhotoUrl(photo_url)

    if (type === 'order' && order_id) {
      // Ownership check: delivery agents may only confirm their assigned orders
      if (!isAdmin) {
        const { data: assignCheck } = await supabaseAdmin
          .from('orders').select('assigned_to').eq('id', order_id).maybeSingle()
        if (!assignCheck || (assignCheck.assigned_to !== null && assignCheck.assigned_to !== user.id)) {
          return NextResponse.json({ error: 'Not assigned to this order.' }, { status: 403 })
        }
      }

      const { data: orderRow, error } = await supabaseAdmin
        .from('orders')
        .update({ status: 'delivered', delivered_at: deliveredAt, delivered_by: deliveredBy })
        .eq('id', order_id)
        .select('user_id, payment_method, quantity, product_id, total_price')
        .single()
      if (error) return NextResponse.json({ error: 'Failed to update order.' }, { status: 500 })

      // Fetch product separately — update().select() doesn't support FK joins in PostgREST
      const { data: productData } = await supabaseAdmin
        .from('products').select('size').eq('id', orderRow.product_id).maybeSingle()
      const productLabel = productData?.size
        ? `${productData.size} x${orderRow.quantity || 1}`
        : 'Milk'
      const dateLabel = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })

      // Customer notifications + COD upsell (non-blocking)
      try {
        const { data: customerProfile } = await supabaseAdmin
          .from('profiles')
          .select('full_name, phone')
          .eq('id', orderRow.user_id)
          .single()
        const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(orderRow.user_id)
        const customerEmail = authUser?.user?.email
        const customerName = customerProfile?.full_name || 'Customer'

        if (customerProfile?.phone) {
          const waResult = await sendDeliveryConfirmed(customerProfile.phone, customerName, dateLabel, productLabel)
          console.log('[DeliveryConfirm] WA delivery result:', waResult)
          if (orderRow.payment_method === 'COD') {
            await notifyCodUpsell({ phone: customerProfile.phone, name: customerName })
          }
          // Check if all 3 trial days are now delivered — send subscribe prompt
          const TRIAL_METHODS = ['COD', 'wallet', 'razorpay']
          if (TRIAL_METHODS.includes(orderRow.payment_method)) {
            try {
              const threeDaysAgo = new Date()
              threeDaysAgo.setDate(threeDaysAgo.getDate() - 3)
              const sinceStr = threeDaysAgo.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
              const { data: recentDelivered } = await supabaseAdmin
                .from('orders')
                .select('id')
                .eq('user_id', orderRow.user_id)
                .eq('status', 'delivered')
                .in('payment_method', TRIAL_METHODS)
                .gte('delivery_date', sinceStr)
              if (recentDelivered?.length === 3) {
                await notifyTrialEnded({ phone: customerProfile.phone, name: customerName })
              }
            } catch { /* non-blocking */ }
          }
        }

        if (customerEmail) {
          await sendEmail({
            to: customerEmail,
            subject: `✅ Your milk was delivered – Sri Krishnaa Dairy`,
            html: `<div style="font-family:sans-serif;max-width:480px;margin:auto;padding:24px;">
  <h2 style="color:#1a5c38;margin-bottom:8px;">✅ Delivery Confirmed!</h2>
  <p style="color:#555;font-size:14px;">Hi ${customerName},</p>
  <p style="color:#555;font-size:14px;margin-bottom:16px;">Your <strong>${productLabel}</strong> was successfully delivered on <strong>${dateLabel}</strong>.</p>
  <p style="color:#555;font-size:13px;">Questions? Call or WhatsApp <strong>8105054473</strong></p>
  <p style="color:#999;font-size:12px;margin-top:16px;">– Sri Krishnaa Dairy Team</p>
</div>`,
            text: `Hi ${customerName},\n\nYour ${productLabel} was delivered on ${dateLabel}.\n\nQuestions? Call 8105054473\n\n– Sri Krishnaa Dairy Team`,
          })
        }
      } catch (notifyErr) {
        console.error('[DeliveryConfirm] Notification failed:', notifyErr?.message)
      }

      // Wallet deduction for trial (COD) orders — deduct if customer has balance, skip otherwise.
      // Uses deduct_wallet for atomicity + idempotency; the RPC raises if insufficient balance
      // which we intentionally ignore (COD means cash was collected instead).
      try {
        const { data: orderWallet } = await supabaseAdmin
          .from('wallet').select('balance').eq('user_id', orderRow.user_id).maybeSingle()
        const orderPrice = orderRow.total_price ?? 0
        if (orderWallet && (orderWallet.balance || 0) >= orderPrice && orderPrice > 0) {
          await supabaseAdmin.rpc('deduct_wallet', {
            p_user_id: orderRow.user_id,
            p_amount: orderPrice,
            p_description: `Trial order delivery [${order_id}]`,
          })
        }
      } catch { /* non-blocking — insufficient balance is expected for cash COD orders */ }

      // Schedule review request (non-blocking)
      try {
        const today = getISTDate()
        await supabaseAdmin.from('review_requests').upsert({
          user_id: orderRow.user_id,
          delivery_date: today,
          send_after: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          sent: false,
        }, { onConflict: 'user_id,delivery_date', ignoreDuplicates: true })
      } catch { /* non-blocking */ }

      return NextResponse.json({ success: true })
    }

    if (type === 'subscription' && subscription_id && delivery_date) {
      // Ownership check: delivery agents may only confirm their assigned subscriptions
      if (!isAdmin) {
        const { data: assignCheck } = await supabaseAdmin
          .from('subscriptions').select('assigned_to').eq('id', subscription_id).maybeSingle()
        if (!assignCheck || (assignCheck.assigned_to !== null && assignCheck.assigned_to !== user.id)) {
          return NextResponse.json({ error: 'Not assigned to this subscription.' }, { status: 403 })
        }
      }

      // ── Not-delivered path: clear pending without charging ───────────────────
      if (not_delivered) {
        await supabaseAdmin.from('subscriptions').update({ pending_delivery: false }).eq('id', subscription_id)

        const { data: subForMissed } = await supabaseAdmin
          .from('subscriptions')
          .select('user_id, quantity, weekly_schedule')
          .eq('id', subscription_id)
          .single()

        // Transition today's pending snapshot row to 'missed' (or write one if none
        // exists — e.g. a subscription added after the snapshot cron ran). Preserve the
        // frozen quantity on an existing row; never recompute it here. Previously this
        // path wrote nothing to subscription_deliveries at all.
        try {
          const { data: existingDelivery } = await supabaseAdmin
            .from('subscription_deliveries')
            .select('id')
            .eq('subscription_id', subscription_id)
            .eq('delivery_date', delivery_date)
            .maybeSingle()

          if (existingDelivery) {
            await supabaseAdmin.from('subscription_deliveries')
              .update({ not_delivered: true, status: 'missed', delivered_by: deliveredBy })
              .eq('id', existingDelivery.id)
          } else if (subForMissed) {
            await supabaseAdmin.from('subscription_deliveries').upsert({
              subscription_id,
              user_id: subForMissed.user_id,
              delivery_date,
              not_delivered: true,
              status: 'missed',
              delivered_by: deliveredBy,
              quantity: getScheduledQuantity(subForMissed, delivery_date),
              quantity_source: 'confirmed',
            }, { onConflict: 'subscription_id,delivery_date' })
          }
        } catch (err) {
          console.error('[DeliveryConfirm] not_delivered subscription_deliveries write failed:', err?.message)
        }

        try {
          const { data: profile } = subForMissed?.user_id
            ? await supabaseAdmin.from('profiles').select('full_name, apartment_name, flat_number, area').eq('id', subForMissed.user_id).single()
            : { data: null }
          await sendWhatsAppToAdmin(
            `❌ Not Delivered [${delivery_date}]\nCustomer: ${profile?.full_name || subForMissed?.user_id}\n` +
            `Address: ${profile?.apartment_name}, Flat ${profile?.flat_number}, ${profile?.area}\n` +
            `Reported by: ${deliveredBy}`
          )
        } catch { /* non-blocking */ }
        return NextResponse.json({ success: true, not_delivered: true })
      }

      const { data: sub } = await supabaseAdmin
        .from('subscriptions')
        .select('user_id, products(*), quantity, weekly_schedule, discount_percent, pending_delivery, delivery_mode')
        .eq('id', subscription_id)
        .single()

      if (!sub) return NextResponse.json({ error: 'Subscription not found.' }, { status: 404 })
      if (!sub.products) return NextResponse.json({ error: 'Subscription product not found.' }, { status: 404 })

      // Use the frozen quantity from today's snapshot row if one already exists (written
      // by the 5:30 AM cron, or an earlier confirm attempt) — never recompute live here.
      // Recomputing would let a same-day subscription edit between snapshot and
      // confirmation silently change what actually gets billed, reintroducing the exact
      // drift the snapshot exists to prevent. Only fall back to a live computation when
      // no snapshot row exists at all (e.g. a subscription reactivated/created after the
      // cron ran today).
      const { data: existingDelivery } = await supabaseAdmin
        .from('subscription_deliveries')
        .select('quantity, bottles_returned')
        .eq('subscription_id', subscription_id)
        .eq('delivery_date', delivery_date)
        .maybeSingle()
      const effectiveQty = existingDelivery?.quantity ?? getScheduledQuantity(sub, delivery_date)

      // ── Bottle count (keep_bottle only) ─────────────────────────────────────
      // Bottles with customer = before − returned today + delivered today.
      // Skipped if this delivery already recorded a return count (a retried confirm),
      // so a retry can't double-count. Callers that don't send a count (admin status
      // dropdown) leave the bottle count unchanged.
      const isKeepBottle = sub.delivery_mode === 'keep_bottle'
      let bottleInfo = null
      if (isKeepBottle && bottles_returned != null) {
        const returnedNum = Number(bottles_returned)
        if (!Number.isInteger(returnedNum) || returnedNum < 0 || returnedNum > 50) {
          return NextResponse.json({ error: 'Select how many bottles were returned.' }, { status: 400 })
        }
        const { data: bottleProfile } = await supabaseAdmin
          .from('profiles').select('unreturned_bottles').eq('id', sub.user_id).single()
        const heldBefore = bottleProfile?.unreturned_bottles || 0
        if (existingDelivery?.bottles_returned != null) {
          bottleInfo = { returned: existingDelivery.bottles_returned, held: heldBefore }
        } else {
          const returned = Math.min(returnedNum, heldBefore)
          // Saved to the profile only after the delivery row is written (below).
          bottleInfo = { returned, held: heldBefore - returned + effectiveQty, needsSave: true }
        }
      }

      // ── Deduct wallet on delivery confirmation (atomic via DB function) ───────
      const dailyAmount = calcDailyAmount(sub.products.price, effectiveQty, sub.discount_percent || 0)
      const description = `Daily subscription ${subscription_id} [${delivery_date}]`

      // deduct_wallet is an atomic Postgres function: it locks the wallet row,
      // checks idempotency via description, deducts, and inserts the transaction
      // in a single transaction — preventing double-deduction race conditions.
      //
      // The RPC call is wrapped in try/catch deliberately: this whole block used to run
      // AFTER the subscription_deliveries row was already marked 'delivered', so a
      // transient network/timeout error calling this RPC (a JS exception, not a returned
      // {error}) would bubble past the handling below, 500 the request, and leave the row
      // stuck showing 'delivered' with no wallet_transactions row and no failed_deductions
      // record at all — a paid-for delivery that was never actually charged, with no trace
      // of what happened. Marking the row delivered now happens only after this resolves
      // one way or the other, so a genuine failure here leaves the row untouched (still
      // 'pending' from the snapshot) and lets the agent safely retry — deduct_wallet is
      // idempotent on `description`, so a retry can't double-charge.
      // p_allow_negative: true — the milk is already physically delivered by the time this
      // runs, so blocking the charge on insufficient balance doesn't undo the delivery, it
      // just leaves it unrecorded. Instead the wallet is allowed to go negative; the
      // subscription is deactivated below once it does, with admin notified of both.
      let newBalanceResult, deductError
      try {
        const rpcResult = await supabaseAdmin.rpc('deduct_wallet', {
          p_user_id: sub.user_id,
          p_amount: dailyAmount,
          p_description: description,
          p_allow_negative: true,
        })
        newBalanceResult = rpcResult.data
        deductError = rpcResult.error
      } catch (rpcErr) {
        console.error('[DeliveryConfirm] deduct_wallet RPC threw unexpectedly:', rpcErr?.message)
        return NextResponse.json({ error: 'Could not process payment — please try confirming again.' }, { status: 502 })
      }

      const deductedOk = !deductError
      const newBalance = newBalanceResult ?? 0

      // Record delivery log — persist the quantity actually scheduled for this date so
      // later changes to the subscription's current quantity don't rewrite history. Only
      // written now that the wallet deduction outcome (success or handled failure) is known.
      const { error: upsertError } = await supabaseAdmin.from('subscription_deliveries').upsert({
        subscription_id,
        user_id: sub.user_id,
        delivery_date,
        delivered_at: deliveredAt,
        delivered_by: deliveredBy,
        not_delivered: false,
        status: 'delivered',
        bottle_returned: bottleInfo ? bottleInfo.returned >= effectiveQty : true,
        ...(bottleInfo ? { bottles_returned: bottleInfo.returned } : {}),
        quantity: effectiveQty,
        quantity_source: 'confirmed',
        ...(safePhotoUrl ? { photo_url: safePhotoUrl } : {}),
      }, { onConflict: 'subscription_id,delivery_date' })

      if (upsertError) {
        console.error('[DeliveryConfirm] upsert failed:', upsertError.message, upsertError.code)
      } else {
        console.log('[DeliveryConfirm] upsert SUCCESS sub:', subscription_id, 'date:', delivery_date)
        if (bottleInfo?.needsSave) {
          await supabaseAdmin.from('profiles').update({ unreturned_bottles: bottleInfo.held }).eq('id', sub.user_id)
        }
      }

      // ── Send delivery WhatsApp confirmation — always, regardless of wallet state ─
      try {
        const { data: deliveryProfile } = await supabaseAdmin
          .from('profiles').select('full_name, phone').eq('id', sub.user_id).single()
        const deliveryName = deliveryProfile?.full_name || 'Customer'
        const dateLabel = new Date(delivery_date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
        const productLabel = sub.products?.size || 'Milk'
        if (deliveryProfile?.phone) {
          await sendDeliveryConfirmed(deliveryProfile.phone, deliveryName, dateLabel, productLabel, newBalance, bottleInfo)
        }
      } catch (waErr) {
        console.error('[Delivery] WhatsApp send failed:', waErr?.message)
      }

      if (deductedOk) {

          // ── Streak + streak reward ──────────────────────────────────────────
          // Streak = consecutive days with a delivery. Every STREAK_REWARD_DAYS in a row
          // credits STREAK_REWARD_AMOUNT to the wallet (idempotent on description).
          try {
            const { data: profileData } = await supabaseAdmin
              .from('profiles')
              .select('full_name, phone, streak_count, last_delivery_date, badges')
              .eq('id', sub.user_id)
              .single()
            if (profileData) {
              const today = getISTDate()
              const yesterday = new Date()
              yesterday.setDate(yesterday.getDate() - 1)
              const yesterdayStr = yesterday.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
              // Only yesterday counts as consecutive; same-day (2nd sub confirmed today) must not double-increment streak
              const alreadyCountedToday = profileData.last_delivery_date === today
              const isConsecutive = profileData.last_delivery_date === yesterdayStr
              const newStreak = alreadyCountedToday
                ? (profileData.streak_count || 0)
                : isConsecutive ? (profileData.streak_count || 0) + 1 : 1
              const newBadges = [...(profileData.badges || [])]
              if (newStreak >= 7 && !newBadges.includes('fresh_start')) newBadges.push('fresh_start')
              if (newStreak >= 30 && !newBadges.includes('milk_lover')) newBadges.push('milk_lover')
              if (newStreak >= 90 && !newBadges.includes('health_champion')) newBadges.push('health_champion')
              if (newStreak >= 365 && !newBadges.includes('dairy_legend')) newBadges.push('dairy_legend')
              await supabaseAdmin.from('profiles').update({
                streak_count: newStreak,
                last_delivery_date: today,
                badges: newBadges,
              }).eq('id', sub.user_id)

              if (!alreadyCountedToday && newStreak > 0 && newStreak % STREAK_REWARD_DAYS === 0) {
                const { data: rewardBalance, error: rewardError } = await supabaseAdmin.rpc('credit_wallet', {
                  p_user_id: sub.user_id,
                  p_amount: STREAK_REWARD_AMOUNT,
                  p_description: `Streak reward: ${newStreak} days in a row [${today}]`,
                })
                if (rewardError) {
                  console.error('[DeliveryConfirm] streak reward credit failed:', rewardError.message)
                } else if (profileData.phone) {
                  notifyWalletCredited(profileData.phone, profileData.full_name || 'Customer', STREAK_REWARD_AMOUNT, rewardBalance).catch(() => {})
                }
              }
            }
          } catch (streakErr) {
            console.error('[DeliveryConfirm] streak update failed:', streakErr?.message)
          }

          // Send delivery confirmation email
          try {
            const { data: deliveryAuthUser } = await supabaseAdmin.auth.admin.getUserById(sub.user_id)
            const deliveryEmail = deliveryAuthUser?.user?.email
            if (deliveryEmail) {
              const { data: deliveryProfile } = await supabaseAdmin
                .from('profiles').select('full_name').eq('id', sub.user_id).single()
              const deliveryName = deliveryProfile?.full_name || 'Customer'
              const dateLabel = new Date(delivery_date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
              const productLabel = sub.products?.size || 'Milk'
              await sendOrderConfirmationEmail({
                to: deliveryEmail,
                name: deliveryName,
                product: productLabel,
                quantity: effectiveQty,
                deliveryDate: dateLabel,
                deliverySlot: sub.products?.delivery_slot || delivery_date,
                totalAmount: dailyAmount,
              })
            }
          } catch (notifyErr) {
            console.error('[Delivery] Email notification failed:', notifyErr?.message)
          }

          if (newBalance < 0) {
            // Wallet went negative on this delivery — deactivate the subscription and
            // notify admin of both the negative balance and the resulting deactivation
            // (two distinct events, reported separately per admin request).
            try {
              const { data: negProfile } = await supabaseAdmin
                .from('profiles').select('full_name, phone, email').eq('id', sub.user_id).maybeSingle()
              const negName = negProfile?.full_name || 'Customer'

              await notifyAdmin(
                `Wallet Went Negative — ${negName}`,
                `⚠️ ${negName}'s wallet went negative after today's delivery.\nBalance: ₹${newBalance}\nDelivery: ${sub.products?.size || 'Milk'} × ${effectiveQty} on ${delivery_date}\nPhone: ${negProfile?.phone || 'N/A'}`
              )
              createAdminNotification({
                type: 'wallet_negative',
                title: `Wallet negative — ${negName}`,
                body: `Balance: ₹${newBalance} after delivery on ${delivery_date} | Phone: ${negProfile?.phone || 'N/A'}`,
                link_tab: 'customers',
              })

              await supabaseAdmin.from('subscriptions').update({ is_active: false, pending_delivery: false }).eq('id', subscription_id)

              await notifyAdmin(
                `Subscription Deactivated — ${negName}`,
                `🚫 Subscription #${subscription_id} auto-deactivated — wallet balance ₹${newBalance} is negative.\nCustomer: ${negName}\nPhone: ${negProfile?.phone || 'N/A'}`
              )
              createAdminNotification({
                type: 'subscription_stopped',
                title: `Subscription deactivated — ${negName}`,
                body: `Negative balance ₹${newBalance} | Phone: ${negProfile?.phone || 'N/A'}`,
                link_tab: 'customers',
              })

              const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(sub.user_id)
              const email = authUser?.user?.email || negProfile?.email
              if (email) await sendLowBalanceEmail({ to: email, name: negName, balance: newBalance })
              if (negProfile?.phone) {
                await notifySubscriptionStopped({ phone: negProfile.phone, name: negName, balance: newBalance })
              }
            } catch (negErr) {
              console.error('[DeliveryConfirm] negative-balance handling failed:', negErr?.message)
            }
          } else {
            const lowBalanceThreshold = dailyAmount * 7
            if (newBalance < lowBalanceThreshold) {
              try {
                const { data: userProfile } = await supabaseAdmin
                  .from('profiles').select('full_name, phone, email').eq('id', sub.user_id).single()
                const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(sub.user_id)
                const email = authUser?.user?.email || userProfile?.email
                const name = userProfile?.full_name || email
                if (email) await sendLowBalanceEmail({ to: email, name, balance: newBalance })
                if (userProfile?.phone) await sendLowBalanceAlert(userProfile.phone, name, newBalance)
              } catch { /* non-blocking */ }
            }
          }
      } else if (deductError) {
        // deduct_wallet now only fails here for a genuine problem (e.g. wallet row missing)
        // — insufficient balance no longer raises, since p_allow_negative:true is passed above.
        console.error('[DeliveryConfirm] deduct_wallet failed unexpectedly:', deductError.message)
        createAdminNotification({
          type: 'subscription_stopped',
          title: `Delivery payment failed — subscription ${subscription_id}`,
          body: `deduct_wallet error: ${deductError.message}`,
          link_tab: 'customers',
        })
      }

      // Clear pending_delivery flag
      await supabaseAdmin.from('subscriptions').update({ pending_delivery: false }).eq('id', subscription_id)


      // Schedule review request (non-blocking)
      try {
        await supabaseAdmin.from('review_requests').upsert({
          user_id: sub.user_id,
          delivery_date,
          send_after: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          sent: false,
        }, { onConflict: 'user_id,delivery_date', ignoreDuplicates: true })
      } catch { /* non-blocking */ }

      return NextResponse.json({ success: true })
    }

    if (type === 'addon' && addon_id) {
      const { data: addonOrder, error: addonError } = await supabaseAdmin
        .from('addon_orders')
        .update({ status: 'delivered', delivered_at: deliveredAt, delivered_by: deliveredBy })
        .eq('id', addon_id)
        .select('user_id, total_price, product_id, quantity, delivery_date')
        .single()

      if (addonError) {
        console.error('[delivery/confirm] addon update error:', addonError)
        return NextResponse.json({ error: addonError.message || 'Failed to update addon order' }, { status: 500 })
      }
      if (!addonOrder) return NextResponse.json({ error: 'Addon order not found' }, { status: 404 })

      const amount = addonOrder.total_price || 0
      if (amount > 0) {
        // Atomic deduction via DB function — raises on insufficient balance which we ignore
        // (delivery still counts; admin can resolve payment separately)
        try {
          await supabaseAdmin.rpc('deduct_wallet', {
            p_user_id: addonOrder.user_id,
            p_amount: amount,
            p_description: `Add-on delivery [${addon_id}] [${addonOrder.delivery_date}]`,
          })
        } catch { /* non-blocking — low balance does not block delivery confirmation */ }
      }

      return NextResponse.json({ success: true })
    }

    return NextResponse.json({ error: 'Invalid input.' }, { status: 400 })
  } catch (err) {
    return NextResponse.json({ error: 'Server error.' }, { status: 500 })
  }
}
