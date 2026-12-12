#property strict
#property version   "0.1.0"
#property description "NoAds Trade Tracker read-only MT5 bridge EA. No trading functions."

input string InpBridgeBaseUrl = "https://bridge.example.com";
input string InpTerminalId = "terminal_replace_me";
input string InpTerminalToken = "";
input string InpSnapshotSymbol = "EURUSD";
input int    InpPollIntervalSeconds = 5;
input int    InpHttpTimeoutMs = 7000;

string BaseUrl()
{
   string value = InpBridgeBaseUrl;
   while(StringLen(value) > 0 && StringSubstr(value, StringLen(value)-1, 1) == "/")
      value = StringSubstr(value, 0, StringLen(value)-1);
   return value;
}

string IsoUtc()
{
   MqlDateTime dt;
   TimeToStruct(TimeGMT(), dt);
   return StringFormat("%04d-%02d-%02dT%02d:%02d:%02dZ",
      dt.year, dt.mon, dt.day, dt.hour, dt.min, dt.sec);
}

string JsonEscape(string value)
{
   StringReplace(value, "\\", "\\\\");
   StringReplace(value, "\"", "\\\"");
   StringReplace(value, "\r", "\\r");
   StringReplace(value, "\n", "\\n");
   StringReplace(value, "\t", "\\t");
   return value;
}

bool HttpJson(string method, string path, string body, int &status, string &response)
{
   if(StringLen(InpTerminalToken) < 32)
   {
      Print("Bridge token missing or too short; configure EA input securely.");
      return false;
   }
   string headers = "Authorization: Bearer " + InpTerminalToken + "\r\nContent-Type: application/json\r\n";
   char payload[];
   int payloadSize = 0;
   if(StringLen(body) > 0)
   {
      StringToCharArray(body, payload, 0, WHOLE_ARRAY, CP_UTF8);
      payloadSize = ArraySize(payload) - 1; // exclude terminating NUL
   }
   char result[];
   string resultHeaders;
   ResetLastError();
   status = WebRequest(method, BaseUrl() + path, headers, InpHttpTimeoutMs,
                      payload, payloadSize, result, resultHeaders);
   if(status == -1)
   {
      int err = GetLastError();
      PrintFormat("Bridge HTTP request failed. path=%s terminal_error=%d", path, err);
      response = "";
      return false;
   }
   response = CharArrayToString(result, 0, -1, CP_UTF8);
   return true;
}

string SnapshotId()
{
   MqlDateTime dt;
   TimeToStruct(TimeGMT(), dt);
   // Snapshot IDs must remain within the bridge validId limit (3-80 chars),
   // regardless of the configured terminal ID length.
   return StringFormat("snap_%04d%02d%02d_%02d%02d%02d_%d",
      dt.year, dt.mon, dt.day, dt.hour, dt.min, dt.sec, MathRand());
}

string AccountSnapshotJson()
{
   long login = AccountInfoInteger(ACCOUNT_LOGIN);
   string server = JsonEscape(AccountInfoString(ACCOUNT_SERVER));
   string currency = JsonEscape(AccountInfoString(ACCOUNT_CURRENCY));
   double balance = AccountInfoDouble(ACCOUNT_BALANCE);
   double equity = AccountInfoDouble(ACCOUNT_EQUITY);
   double margin = AccountInfoDouble(ACCOUNT_MARGIN);
   return StringFormat("{\"login\":\"%I64d\",\"server\":\"%s\",\"platform\":\"mt5\",\"balance\":%.2f,\"equity\":%.2f,\"margin\":%.2f,\"currency\":\"%s\"}",
      login, server, balance, equity, margin, currency);
}

string QuoteSnapshotJson()
{
   MqlTick tick;
   if(!SymbolInfoTick(InpSnapshotSymbol, tick))
      return "{}";
   int digits = (int)SymbolInfoInteger(InpSnapshotSymbol, SYMBOL_DIGITS);
   string symbol = JsonEscape(InpSnapshotSymbol);
   MqlDateTime brokerDt;
   TimeToStruct(tick.time, brokerDt);
   string brokerTime = StringFormat("%04d-%02d-%02dT%02d:%02d:%02d",
      brokerDt.year, brokerDt.mon, brokerDt.day, brokerDt.hour, brokerDt.min, brokerDt.sec);
   return StringFormat("{\"symbol\":\"%s\",\"bid\":%s,\"ask\":%s,\"time\":\"%s\",\"timeBasis\":\"broker_server\"}",
      symbol, DoubleToString(tick.bid, digits), DoubleToString(tick.ask, digits),
      JsonEscape(brokerTime));
}

string OrdersJson()
{
   string json = "[";
   bool first = true;
   for(int i = 0; i < OrdersTotal(); i++)
   {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0) continue;
      if(!first) json += ",";
      first = false;
      string symbol = JsonEscape(OrderGetString(ORDER_SYMBOL));
      long type = OrderGetInteger(ORDER_TYPE);
      double volume = OrderGetDouble(ORDER_VOLUME_CURRENT);
      double price = OrderGetDouble(ORDER_PRICE_OPEN);
      double sl = OrderGetDouble(ORDER_SL);
      double tp = OrderGetDouble(ORDER_TP);
      json += StringFormat("{\"ticket\":\"%I64u\",\"symbol\":\"%s\",\"type\":%I64d,\"volume\":%s,\"price\":%s,\"sl\":%s,\"tp\":%s}",
         ticket, symbol, type, DoubleToString(volume, 8), DoubleToString(price, 10),
         DoubleToString(sl, 10), DoubleToString(tp, 10));
   }
   return json + "]";
}

string PositionsJson()
{
   string json = "[";
   bool first = true;
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(!first) json += ",";
      first = false;
      string symbol = JsonEscape(PositionGetString(POSITION_SYMBOL));
      long type = PositionGetInteger(POSITION_TYPE);
      double volume = PositionGetDouble(POSITION_VOLUME);
      double price = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl = PositionGetDouble(POSITION_SL);
      double tp = PositionGetDouble(POSITION_TP);
      double profit = PositionGetDouble(POSITION_PROFIT);
      json += StringFormat("{\"ticket\":\"%I64u\",\"symbol\":\"%s\",\"type\":%I64d,\"volume\":%s,\"price\":%s,\"sl\":%s,\"tp\":%s,\"profit\":%s}",
         ticket, symbol, type, DoubleToString(volume, 8), DoubleToString(price, 10),
         DoubleToString(sl, 10), DoubleToString(tp, 10), DoubleToString(profit, 2));
   }
   return json + "]";
}

string ExtractJsonString(string json, string key)
{
   string marker = "\"" + key + "\":\"";
   int start = StringFind(json, marker);
   if(start < 0) return "";
   start += StringLen(marker);
   int finish = StringFind(json, "\"", start);
   if(finish < 0) return "";
   return StringSubstr(json, start, finish - start);
}

bool SendHeartbeat()
{
   bool connected = (bool)TerminalInfoInteger(TERMINAL_CONNECTED);
   bool tradeAllowed = (bool)TerminalInfoInteger(TERMINAL_TRADE_ALLOWED)
                       && (bool)MQLInfoInteger(MQL_TRADE_ALLOWED);
   string body = StringFormat("{\"reportedAt\":\"%s\",\"terminalConnected\":%s,\"tradingAllowed\":%s,\"eaVersion\":\"0.1.0\"}",
      IsoUtc(), connected ? "true" : "false", tradeAllowed ? "true" : "false");
   int status;
   string response;
   bool transport = HttpJson("POST", "/v1/terminals/" + InpTerminalId + "/heartbeat", body, status, response);
   if(!transport || status != 200)
   {
      PrintFormat("Heartbeat not accepted. http=%d response=%s", status, response);
      return false;
   }
   return true;
}

bool PollCommand(string &commandId, string &commandType)
{
   string body = "{\"reportedAt\":\"" + IsoUtc() + "\"}";
   int status;
   string response;
   if(!HttpJson("POST", "/v1/terminals/" + InpTerminalId + "/commands/poll", body, status, response)
      || status != 200)
   {
      PrintFormat("Command poll failed. http=%d response=%s", status, response);
      return false;
   }
   commandId = ExtractJsonString(response, "commandId");
   commandType = ExtractJsonString(response, "type");
   return (commandId != "");
}

bool SendReadSnapshot(string commandId)
{
   string snapshotId = SnapshotId();
   string capturedAt = IsoUtc();
   string quote = QuoteSnapshotJson();
   if(quote == "{}")
   {
      Print("Snapshot withheld: no quote for configured symbol ", InpSnapshotSymbol);
      return false;
   }
   string body = "{\"snapshotId\":\"" + JsonEscape(snapshotId) + "\","
      + "\"capturedAt\":\"" + capturedAt + "\","
      + "\"account\":" + AccountSnapshotJson() + ","
      + "\"quote\":" + quote + ","
      + "\"orders\":" + OrdersJson() + ","
      + "\"positions\":" + PositionsJson() + ","
      + "\"historyCoverage\":{\"complete\":false,\"from\":null,\"to\":\"" + capturedAt + "\",\"note\":\"active orders and positions only; historical deals not queried\"}}";

   int status;
   string response;
   bool accepted = HttpJson("POST", "/v1/terminals/" + InpTerminalId + "/snapshots", body, status, response)
                   && status == 201;
   if(!accepted)
      PrintFormat("Snapshot was not accepted. http=%d response=%s", status, response);

   string ack = StringFormat("{\"success\":%s,\"reportedAt\":\"%s\",\"snapshotId\":\"%s\",\"errorCode\":%s}",
      accepted ? "true" : "false", IsoUtc(), JsonEscape(snapshotId),
      accepted ? "null" : "\"snapshot_rejected\"");
   int ackStatus;
   string ackResponse;
   bool ackSent = HttpJson("POST", "/v1/terminals/" + InpTerminalId + "/commands/" + commandId + "/ack",
                           ack, ackStatus, ackResponse) && ackStatus == 200;
   if(!ackSent)
      PrintFormat("Command acknowledgement not accepted; reconcile from server state. http=%d", ackStatus);
   return accepted && ackSent;
}

int OnInit()
{
   if(StringLen(InpTerminalId) < 3 || StringLen(InpTerminalToken) < 32)
   {
      Print("Set the enrolled terminal ID and issued terminal token in EA inputs.");
      return INIT_PARAMETERS_INCORRECT;
   }
   if(StringFind(BaseUrl(), "https://") != 0)
   {
      Print("Refusing non-HTTPS bridge URL. Use TLS.");
      return INIT_PARAMETERS_INCORRECT;
   }
   MathSrand((uint)TimeLocal());
   EventSetTimer(MathMax(1, InpPollIntervalSeconds));
   Print("NoAds MT5 read-only bridge EA initialized. Trading commands are not implemented.");
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
}

void OnTimer()
{
   if(!SendHeartbeat()) return;
   string commandId, commandType;
   if(!PollCommand(commandId, commandType)) return;
   if(commandType != "read_snapshot")
   {
      Print("Ignoring unknown/non-allowlisted command type: ", commandType);
      return;
   }
   SendReadSnapshot(commandId);
}
