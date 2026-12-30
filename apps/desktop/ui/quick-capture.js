const invoke = window.__TAURI__.core.invoke
const field = document.querySelector("textarea")
const statusLine = document.querySelector("output")
const tags = [...document.querySelectorAll("[data-tag]")]
const shortcuts = /@私密|!今日|!今晚|(?:(?<!\S)|(?<=@私密|!今日|!今晚))@(?:今日|今|今晚|晚|现在|today|evening|now|private)(?=\s|$|@私密|!今日|!今晚)/gi
const aliases = {
  "!今日": "@今日", "@今": "@今日", "@today": "@今日",
  "!今晚": "@今晚", "@晚": "@今晚", "@evening": "@今晚",
  "@now": "@现在", "@private": "@私密",
}
const canonical = token => aliases[token.toLowerCase()] || token
function selected() {
  const tokens = (field.value.match(shortcuts) || []).map(canonical)
  return [tokens.includes("@私密") && "@私密", tokens.findLast(token => token !== "@私密")]
}
function refresh() {
  const active = selected()
  for (const button of tags) button.setAttribute("aria-pressed", active.includes(button.dataset.tag))
}
for (const button of tags) {
  button.onclick = () => {
    if (field.disabled) return
    const tag = button.dataset.tag
    const remove = selected().includes(tag)
    const text = field.value.replace(shortcuts, token =>
      (canonical(token) === "@私密") === (tag === "@私密") ? "" : token)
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
