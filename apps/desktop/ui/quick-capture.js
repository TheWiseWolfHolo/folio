const invoke = window.__TAURI__.core.invoke
const field = document.querySelector("textarea")
const statusLine = document.querySelector("output")
const tags = [...document.querySelectorAll("[data-tag]")]
const tokens = () => field.value.match(/@私密|!今日|!今晚/g) || []
function refresh() {
  for (const button of tags) button.setAttribute("aria-pressed", tokens().includes(button.dataset.tag))
}
for (const button of tags) {
  button.onclick = () => {
    if (field.disabled) return
    const tag = button.dataset.tag
    const remove = tokens().includes(tag)
    const text = field.value.replace(tag.startsWith("!") ? /!今日|!今晚/g : /@私密/g, "")
    field.value = remove ? text.trimStart() : tag + " " + text.trimStart()
    refresh()
    field.focus()
  }
}
let draftOrigin
field.oninput = () => {
  if (!field.value) draftOrigin = invoke("workspace").catch(() => null)
  statusLine.value = ""
  refresh()
}
window.onfocus = () => {
  field.focus()
  if (!field.value) draftOrigin = invoke("workspace").catch(() => null)
}
async function dismiss() { await invoke("dismiss") }
async function save() {
  if (field.disabled || !field.value.trim()) return
  field.disabled = true
  try {
    const origin = (await draftOrigin) || await invoke("workspace")
    await invoke("capture", {text:field.value, origin})
    field.value = ""
    statusLine.value = ""
    refresh()
    await dismiss()
  } catch (error) {
    statusLine.value = String(error)
  } finally {
    field.disabled = false
    field.focus()
  }
}
document.onkeydown = event => {
  if (event.isComposing || event.keyCode === 229 || event.repeat) return
  if (event.key === "Escape") dismiss()
  if (event.key === "Enter" && !event.shiftKey && event.target === field) {
    event.preventDefault()
    save()
  }
}
document.querySelector("#save").onclick = save
document.querySelector("#dismiss").onclick = dismiss
refresh()
