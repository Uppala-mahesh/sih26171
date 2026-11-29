const grantBtn = document.getElementById('grantBtn')
const statusBox = document.getElementById('statusBox')
const iconWrap = document.getElementById('iconWrap')

function showSuccess(message) {
  iconWrap.textContent = '✓'
  iconWrap.style.background = 'rgba(34, 197, 94, 0.2)'
  iconWrap.style.borderColor = 'rgba(34, 197, 94, 0.4)'
  grantBtn.style.display = 'none'
  statusBox.className = 'status success'
  statusBox.textContent = message
  window.setTimeout(() => window.close(), 2000)
}

async function requestMic() {
  grantBtn.disabled = true
  grantBtn.textContent = 'Requesting permission...'
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach((track) => track.stop())
    showSuccess('Microphone permission granted. You can use voice input in Drishti.')
  } catch {
    grantBtn.disabled = false
    grantBtn.textContent = 'Try Again'
    statusBox.className = 'status error'
    statusBox.textContent = 'Permission was denied or blocked. Allow microphone access in Chrome, then try again.'
  }
}

grantBtn?.addEventListener('click', requestMic)

window.addEventListener('load', () => {
  window.setTimeout(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach((track) => track.stop())
      showSuccess('Microphone is already allowed. You can use voice input in Drishti.')
    } catch {
      // Wait for the user to grant permission from the button.
    }
  }, 300)
})
