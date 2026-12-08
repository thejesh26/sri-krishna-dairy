'use client'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '../lib/supabase'
import Footer from '../components/Footer'
import { getTowerOptions, extractFlatNo } from '../lib/address'

export default function SignUp() {
  const router = useRouter()
  const [form, setForm] = useState({
    full_name: '', phone: '', email: '', password: '',
    area: '', tower: '', apartment_choice: '', building_name: '', flat_number: '', landmark: '', referral_code: ''
  })
  const [apartments, setApartments] = useState([])
  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [message, setMessage] = useState('')
  const [nextPath, setNextPath] = useState('')

  useEffect(() => {
    fetch('/api/apartments').then(r => r.json()).then(setApartments).catch(() => {})
    const n = new URLSearchParams(window.location.search).get('next')
    if (n && n.startsWith('/') && !n.startsWith('//')) setNextPath(n)
  }, [])

  // 'other' or empty = individual house / free-text address; otherwise holds an apartment id
  const isOtherAddress = form.apartment_choice === 'other' || !form.apartment_choice
  const selectedApartment = !isOtherAddress ? apartments.find(a => String(a.id) === form.apartment_choice) : null

  const serviceAreas = [
    'Kattigenahalli',
    'Hunasamaranahalli',
    'Chidananda Reddy Layout',
    'Niranthara Layout',
    'Muneshwar Nagar',
    'Sathanur',
    'Venkatala',
    'Bagalur Cross',
    'Palahalli',
    'Kogilu',
    'Srinivasapura',
  ]

  // Password strength checks — computed on every render, no extra state needed
  const pwdChecks = {
    length:  form.password.length >= 8,
    upper:   /[A-Z]/.test(form.password),
    lower:   /[a-z]/.test(form.password),
    number:  /[0-9]/.test(form.password),
  }
  const isPasswordStrong = Object.values(pwdChecks).every(Boolean)

  const handleChange = (e) => {
    const { name, value } = e.target
    if (name === 'phone') {
      setForm({ ...form, phone: value.replace(/\D/g, '').slice(0, 10) })
      return
    }
    if (name === 'apartment_choice') {
      setForm({ ...form, apartment_choice: value, tower: '' })
      return
    }
    setForm({ ...form, [name]: value })
  }

  const handleSignUp = async (e) => {
    e.preventDefault()
    setLoading(true)
    setMessage('')

    // Validate phone number before hitting the API
    if (!/^[0-9]{10}$/.test(form.phone)) {
      setMessage('Phone number must be exactly 10 digits.')
      setLoading(false)
      return
    }

    // Enforce password policy
    if (!isPasswordStrong) {
      setMessage('Password needs at least 8 characters, including an uppercase letter, a lowercase letter, and a number.')
      setLoading(false)
      return
    }

    // Save to leads before auth so we capture intent even if they abandon
    await fetch('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: form.email, name: form.full_name, phone: form.phone }),
    }).catch(() => {})

    const { data, error } = await supabase.auth.signUp({
      email: form.email,
      password: form.password,
    })

    if (error) {
      setMessage('Error: ' + error.message)
      setLoading(false)
      return
    }

    const apartmentName = selectedApartment ? selectedApartment.name : form.building_name
    const fullAddress = apartmentName + ', ' + form.flat_number + ', ' + form.area + ', Bangalore'
    // Generate a unique referral code for this new user
    const newReferralCode = data.user.id.replace(/-/g, '').substring(0, 8).toUpperCase()

    const { error: profileError } = await supabase.from('profiles').insert({
      id: data.user.id,
      full_name: form.full_name,
      phone: form.phone,
      address: fullAddress,
      apartment_id: selectedApartment ? selectedApartment.id : null,
      apartment_name: apartmentName,
      flat_number: form.flat_number,
      area: form.area,
      landmark: form.landmark,
      referral_code: newReferralCode,
      tower: !isOtherAddress ? (form.tower || null) : null,
      flat_no: extractFlatNo(form.flat_number),
    })

    if (profileError) {
      await supabase.auth.signOut()
      setMessage('Account setup failed. Please try signing up again. (' + profileError.message + ')')
    } else {
      // If referred by someone, record the referral.
      // Uses validate_referral_code() (SECURITY DEFINER) because the profiles SELECT
      // policy no longer allows broad reads — a new user can only see their own row.
      if (form.referral_code.trim()) {
        const code = form.referral_code.trim().toUpperCase()
        const { data: referrerId } = await supabase.rpc('validate_referral_code', { p_code: code })
        if (referrerId && referrerId !== data.user.id) {
          await supabase.from('referrals').insert({
            referrer_id: referrerId,
            referred_id: data.user.id,
            status: 'pending',
          })
          // Referral bonus (₹100 each) paid after 30 deliveries — handled by lib/referrals.js
        }
      }
      // Mark lead as converted now that profile exists
      try {
        const { data: { session: newSession } } = await supabase.auth.getSession()
        if (newSession?.access_token) {
          await fetch('/api/auth/callback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${newSession.access_token}` },
          })
        }
      } catch { /* non-blocking */ }

      // Send welcome WhatsApp (non-blocking — template must be approved in Meta)
      try {
        await fetch('/api/welcome', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: data.user.id, phone: form.phone, name: form.full_name }),
        })
      } catch { /* non-blocking */ }
      router.push(`/verify-email?email=${encodeURIComponent(form.email)}${nextPath ? `&next=${encodeURIComponent(nextPath)}` : ''}`)
    }
    setLoading(false)
  }

  return (
    <div className="min-h-screen bg-[#fdfbf7] flex flex-col">

      <header className="bg-white px-6 py-4 flex items-center justify-between shadow-sm border-b border-[#e8e0d0]">
        <a href="/" className="flex items-center gap-3">
          <img src="/Logo.jpg" alt="Sri Krishnaa Dairy" className="h-12 w-12 rounded-full object-cover border-2 border-[#d4a017] shadow-sm" />
          <div>
            <h1 className="text-base font-bold text-[#1a5c38] font-[family-name:var(--font-playfair)]">Sri Krishnaa Dairy</h1>
            <p className="text-xs text-[#d4a017] font-medium tracking-wide">FARM FRESH - PURE - NATURAL</p>
          </div>
        </a>
        <a href="/login" className="border border-[#1a5c38] text-[#1a5c38] font-semibold px-4 py-2 rounded text-sm hover:bg-[#1a5c38] hover:text-white transition">
          Login
        </a>
      </header>

      <div className="flex-1 flex items-center justify-center px-4 py-12">
        <div className="bg-white rounded-lg shadow-lg border border-[#e8e0d0] p-8 w-full max-w-xl">

          <div className="text-center mb-8">
            <a href="/">
              <img src="/Logo.jpg" alt="Sri Krishnaa Dairy" className="h-24 w-24 rounded-full mx-auto border-4 border-[#d4a017] object-cover shadow-lg hover:opacity-90 transition" />
            </a>
            <h2 className="font-[family-name:var(--font-playfair)] text-2xl font-bold text-[#1a5c38] mt-4">Create Account</h2>
            <p className="text-sm text-gray-500 mt-1">Join Sri Krishnaa Dairy Farms</p>
          </div>

          <div aria-live="assertive" role="alert">
            {message && (
              <div className={`rounded-lg px-4 py-3 text-sm mb-5 text-center ${
                message.startsWith('Account') ? 'bg-[#f0faf4] text-[#1a5c38] border border-[#c8e6d4]' : 'bg-red-50 text-red-600 border border-red-200'
              }`}>
                {message}
              </div>
            )}
          </div>

          <form onSubmit={handleSignUp} className="flex flex-col gap-4">

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label htmlFor="full_name" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Full Name</label>
                <input id="full_name" name="full_name" placeholder="Your full name" required autoComplete="name"
                  className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7]"
                  onChange={handleChange} />
              </div>
              <div>
                <label htmlFor="phone" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Phone Number</label>
                <input id="phone" name="phone" placeholder="10 digit mobile" required maxLength={10}
                  type="tel" inputMode="numeric" autoComplete="tel-national" value={form.phone}
                  className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7]"
                  onChange={handleChange} />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label htmlFor="email" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Email Address</label>
                <input id="email" name="email" type="email" placeholder="your@email.com" required autoComplete="email"
                  className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7]"
                  onChange={handleChange} />
              </div>
              <div>
                <label htmlFor="password" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Password</label>
                <div className="relative">
                  <input id="password" name="password" type={showPassword ? 'text' : 'password'} placeholder="Min. 8 characters" required autoComplete="new-password"
                    className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7] pr-12"
                    onChange={handleChange} />
                  <button type="button" onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-[#1a5c38] transition">
                    {showPassword ? (
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                      </svg>
                    ) : (
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                      </svg>
                    )}
                  </button>
                </div>
                {/* Real-time password strength indicator */}
                {form.password.length > 0 && (
                  <div className="mt-2 grid grid-cols-2 gap-x-2 gap-y-0.5">
                    {[
                      { key: 'length',  label: '8+ characters' },
                      { key: 'upper',   label: 'Uppercase letter' },
                      { key: 'lower',   label: 'Lowercase letter' },
                      { key: 'number',  label: 'Number' },
                    ].map(({ key, label }) => (
                      <span key={key} className={`text-xs flex items-center gap-1 ${pwdChecks[key] ? 'text-[#1a5c38]' : 'text-gray-500'}`}>
                        {pwdChecks[key] ? '✓' : '○'} {label}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="border-t border-[#e8e0d0] pt-4 mt-1">
              <p className="text-xs font-semibold text-[#d4a017] uppercase tracking-widest mb-3">Delivery Address</p>

              <div className="mb-4">
                <label htmlFor="area" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Select Your Area</label>
                <select id="area" name="area" required onChange={handleChange}
                  className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7] text-[#1c1c1c]">
                  <option value="">-- Select your area --</option>
                  {serviceAreas.map(area => (
                    <option key={area} value={area}>{area}</option>
                  ))}
                  <option value="Other">Other (Near Kattigenahalli)</option>
                </select>
              </div>

              <div className="mb-4">
                <label htmlFor="apartment_choice" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Apartment</label>
                <select id="apartment_choice" name="apartment_choice" required value={form.apartment_choice} onChange={handleChange}
                  className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7] text-[#1c1c1c]">
                  <option value="">-- Select your apartment --</option>
                  {apartments.map(a => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                  <option value="other">Individual House / Other</option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-4 mb-4">
                {isOtherAddress && (
                  <div>
                    <label htmlFor="building_name" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Building / House Name</label>
                    <input id="building_name" name="building_name" placeholder="Eg: Green Valley Apts" required autoComplete="address-line1"
                      className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7]"
                      onChange={handleChange} />
                  </div>
                )}
                <div className={isOtherAddress ? '' : 'col-span-2'}>
                  <label htmlFor="flat_number" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Flat / Door Number</label>
                  <input id="flat_number" name="flat_number" placeholder="Eg: T1-404" required autoComplete="address-line2"
                    className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7]"
                    onChange={handleChange} />
                </div>
              </div>

              {!isOtherAddress && (
                <div className="mb-4">
                  <label htmlFor="tower" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Tower (Optional)</label>
                  <select id="tower" name="tower" value={form.tower} onChange={handleChange}
                    className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7] text-[#1c1c1c]">
                    <option value="">-- No tower --</option>
                    {getTowerOptions(selectedApartment).map(t => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                    <option value="Other">Other</option>
                  </select>
                </div>
              )}

              <div>
                <label htmlFor="landmark" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Landmark (Optional)</label>
                <input id="landmark" name="landmark" placeholder="Eg: Near main gate, opposite park"
                  className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#1a5c38] bg-[#fdfbf7]"
                  onChange={handleChange} />
              </div>
            </div>

            <div>
              <label htmlFor="referral_code" className="text-xs font-semibold text-[#1c1c1c] uppercase tracking-widest mb-1 block">Referral Code (Optional)</label>
              <input id="referral_code" name="referral_code" placeholder="Enter referral code if you have one" autoComplete="off"
                value={form.referral_code}
                onChange={(e) => setForm({ ...form, referral_code: e.target.value.toUpperCase() })}
                className="w-full border border-[#e8e0d0] rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-[#d4a017] bg-[#fdfbf7]" />
              <p className="text-xs text-gray-500 mt-1">🎁 You and your friend each get ₹100 in your wallets after your first 30 deliveries!</p>
            </div>

            <label className="flex items-start gap-3 cursor-pointer bg-[#f0faf4] border border-[#c8e6d4] rounded-lg px-4 py-3">
              <input
                type="checkbox"
                required
                className="mt-0.5 w-4 h-4 flex-shrink-0 accent-[#1a5c38] cursor-pointer"
              />
              <span className="text-xs text-[#1a5c38] leading-relaxed">
                I agree to receive order confirmations and delivery notifications on WhatsApp from{' '}
                <strong>Sri Krishnaa Dairy (8105054473)</strong>. These are required to run your subscription. Standard messaging rates may apply.
              </span>
            </label>

            <button type="submit" disabled={loading}
              className="text-white py-3 rounded-lg font-bold hover:opacity-90 transition mt-2 shadow"
              style={{background:'linear-gradient(135deg, #1a5c38, #2d7a50)'}}>
              {loading ? 'Creating Account...' : 'Create Account'}
            </button>

            <p className="text-center text-xs text-gray-500 mt-4">
              After signing up, check your email for a confirmation link.
              <br />
              Didn't receive it?{' '}
              <a href="https://wa.me/918105054473" target="_blank"
                className="text-[#1a5c38] font-semibold underline">
                Contact us on WhatsApp
              </a>
            </p>

          </form>

          <div className="flex items-center gap-3 my-5">
            <hr className="flex-1 border-[#e8e0d0]" />
            <span className="text-xs text-gray-500">OR</span>
            <hr className="flex-1 border-[#e8e0d0]" />
          </div>

          <p className="text-center text-sm text-gray-500">
            Already have an account?{' '}
            <a href="/login" className="text-[#1a5c38] font-semibold hover:underline">Login</a>
          </p>

        </div>
      </div>

      <Footer variant="public" />

    </div>
  )
}