-- The meter tracks only free requests. Account credit is a separate readout.
local DAY = 86400
local command = "plugin.openrouter-usage.refresh"
local view = { text = "OR …", command = command }
local quota, balance, expires, lastCSS
local pending, nextPoll = false, 0

local function reset(now)
	return now - now % DAY + DAY
end

local function daily(output, now)
	local ok, data = pcall(tern.json.decode, output)
	local reports = ok and type(data) == "table" and data.reports
	if type(reports) ~= "table" or #reports ~= 1 then return end
	local report = reports[1]
	if type(report) ~= "table" or report.provider ~= "openrouter" or type(report.limits) ~= "table" then return end
	local found
	for _, limit in ipairs(report.limits) do
		if type(limit) ~= "table" or limit.id ~= "free-model-daily" then continue end
		local a, w = limit.amount, limit.window
		if found or type(a) ~= "table" or type(w) ~= "table" or w.resetsAt ~= reset(now) * 1000
			or a.unit ~= "requests" or type(a.limit) ~= "number" or a.limit <= 0 or a.limit % 1 ~= 0
			or type(a.used) ~= "number" or a.used < 0 or a.used % 1 ~= 0
			or a.remaining ~= math.max(0, a.limit - a.used) then return end
		found = a
	end
	local usd = type(report.metadata) == "table" and report.metadata.balanceUsd
	if type(usd) == "number" and math.abs(usd) < math.huge then
		return found, string.format(if usd < 0 then "-$%.2f" else "$%.2f", math.abs(usd))
	end
	return found
end

local function update(now)
	local css = ""
	view = { text = "OR —", title = "OpenRouter Free: no current, unambiguous daily quota", command = command }
	if quota then
		local used, elapsed = quota.used / quota.limit * 100, now % DAY / DAY * 100
		local left = math.ceil((reset(now) - now) / 60)
		view.text = string.format("%.0f%%", used)
		view.title = string.format("Free requests: %d used · %d left of %d\nDaily: %.1f%% used · %.1f%% pace (%+.1f pp)\nReset: 00:00 UTC · in %dh%02dm",
			quota.used, quota.remaining, quota.limit, used, elapsed, used - elapsed, math.floor(left / 60), left % 60)
		local color = if used >= 100 then "bad" elseif used >= 80 then "warn" else "t1"
		local fill = if used >= 100 then "#ff506e" elseif used >= 80 then "#efc447" else "#9293ab"
		local width = 7 * (#tostring(quota.used) + #tostring(quota.limit)) + 10
		css = string.format([[
#widgetbar .wg[data-widget='openrouter-usage/usage'] .wg-v {
  position:relative; height:18px; line-height:14px; color:var(--%s); font-variant-numeric:tabular-nums;
  padding-left:22px; padding-right:%dpx;
  background-image:linear-gradient(90deg,#dddde9,#dddde9),linear-gradient(90deg,%s %.2f%%,#86869938 %.2f%%);
  background-size:1.5px 5px,100%% 2px; background-position:%.3f%% 100%%,0%% 100%%; background-repeat:no-repeat;
}
#widgetbar .wg[data-widget='openrouter-usage/usage'] .wg-v::before {
  content:'OR'; position:absolute; top:0; left:0; height:14px; visibility:visible; opacity:1; font-size:10.5px; color:var(--t3);
}
#widgetbar .wg[data-widget='openrouter-usage/usage'] .wg-v::after {
  content:'%d/%d'; position:absolute; top:0; right:0; height:14px; font-size:11px; color:var(--t3);
}]], color, width, fill, math.min(100, used), math.min(100, used), elapsed, quota.used, quota.limit)
		if balance then
			view.title ..= "\nAccount credit: " .. balance .. " USD remaining"
			css ..= string.format([[
#widgetbar .wg[data-widget='openrouter-usage/usage']::after {
  content:'%s'; flex:none; margin-left:8px; padding-left:8px; border-left:1px solid #86869960;
  font-size:11px; line-height:14px; color:var(--t1); font-variant-numeric:tabular-nums;
}]], balance)
		end
	end
	if css ~= lastCSS then tern.css("pace", css); lastCSS = css end
	tern.chrome.refresh()
end

local function poll()
	if pending then return end
	pending = true
	local midnight = reset(os.time())
	local function received(result)
		pending = false
		local now = os.time()
		quota, balance = nil, nil
		if result and result.status == 0 then quota, balance = daily(result.stdout, now) end
		expires = reset(now)
		nextPoll = math.min(now + 300, expires)
		update(now)
		if now >= midnight and not quota then poll() end
	end
	if not pcall(tern.process.run, { "omp", "usage", "--provider", "openrouter", "--json", "--redact" },
		{ timeout_ms = 20000 }, received) then received(nil) end
end

local function tick()
	local now = os.time()
	if quota then
		if now >= expires then quota = nil end
		update(now)
	end
	if now >= nextPoll then poll() end
	tern.timer((60 - now % 60) * 1000, tick)
end

tern.chrome.widget("usage", { name = "OpenRouter Free", render = function() return view end })
tern.command({ id = "refresh", title = "Refresh OpenRouter Free usage", icon = "repeat", run = poll })
tern.timer(0, tick)
