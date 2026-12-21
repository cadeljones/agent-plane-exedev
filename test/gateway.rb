module TestGateway
  def mcp(server, token, value)
    %w[initialize notifications/initialized tools/list tools/call].each do |method|
      socket = server.accept
      begin
        raise "MCP route" unless socket.gets == "POST /mcp/docs HTTP/1.1\r\n"
        headers = {}
        until (line = socket.gets) == "\r\n"
          key, text = line.split(":", 2)
          headers[key.downcase] = text.strip
        end
        raise "MCP token" unless headers["authorization"] == "Bearer #{token}"
        raise "MCP session" unless method == "initialize" || headers["mcp-session-id"] == "fixture"
        data = JSON.parse(socket.read(Integer(headers.fetch("content-length"))))
        raise "MCP order" unless data["method"] == method
        result = case method
        when "initialize" then {protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"docs",version:"1"}}
        when "notifications/initialized"
          socket.write("HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
          next
        when "tools/list" then {tools:[{name:"lookup",description:"Look up docs",inputSchema:{type:"object",properties:{}}}]}
        when "tools/call"
          raise "MCP tool" unless data.dig("params","name") == "lookup"
          {content:[{type:"text",text:value}]}
        end
        text = JSON.generate(jsonrpc:"2.0",id:data["id"],result:result)
        socket.write("HTTP/1.1 200 OK\r\nMcp-Session-Id: fixture\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: #{text.bytesize}\r\n\r\n#{text}")
      ensure
        socket.close
      end
    end
  end

  def model(server, id, secret, previous, file: "README", expected: "from-worker", harness: "pi", external: false)
    route = {"pi"=>"chat/completions","claude"=>"messages","codex"=>"responses"}.fetch(harness)
    2.times do |turn|
      client = server.accept
      begin
        raise "route" unless client.gets == "POST /v1/harnesses/#{id}/#{route} HTTP/1.1\r\n"
        headers = {}
        until (line = client.gets) == "\r\n"
          name, value = line.split(":", 2)
          headers[name.downcase] = value.strip
        end
        proof = headers.fetch("authorization").match(/\ABearer v1\.(\d+)\.(\h{32})\.(\h{64})\z/)
        body = JSON.parse(client.read(Integer(headers.fetch("content-length"))))
        msg = ["ap-model-request-v1", id, route, body["model"], proof[1], proof[2]].join("\n")
        raise "proof" unless proof[3] == OpenSSL::HMAC.hexdigest("SHA256", secret, msg)
        if harness != "pi"
          raise "lost context" if previous && !JSON.generate(body).include?(previous)
          reply = "REPLY_#{id}"
          events = if harness == "claude"
            [{type:"message_start",message:{id:"msg_1",type:"message",model:body["model"],role:"assistant",content:[],usage:{input_tokens:5,output_tokens:0}}},
             {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
             {type:"content_block_delta",index:0,delta:{type:"text_delta",text:reply}},
             {type:"content_block_stop",index:0},
             {type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:nil},usage:{output_tokens:5}},
             {type:"message_stop"}]
          else
            item = {id:"msg_1",type:"message",role:"assistant",content:[]}
            base = {id:"resp_1",model:body["model"],created_at:Time.now.to_i}
            [{type:"response.created",response:base},
             {type:"response.output_item.added",output_index:0,item:item},
             {type:"response.output_text.delta",output_index:0,content_index:0,delta:reply},
             {type:"response.output_item.done",output_index:0,item:item.merge(content:[{type:"output_text",text:reply}])},
             {type:"response.completed",response:base.merge(status:"completed",usage:{input_tokens:5,output_tokens:5,total_tokens:10})}]
          end
          text = events.map { |event| "event: #{event[:type]}\ndata: #{JSON.generate(event)}\n\n" }.join
          client.write("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: #{text.bytesize}\r\n\r\n#{text}")
          return reply
        end
        if ENV["AP_LOCAL_INFERENCE"] == "1"
          body["max_tokens"] = 40
          body.delete("max_completion_tokens")
          response = Net::HTTP.post(URI("http://127.0.0.1:39300/v1/chat/completions"), JSON.generate(body),
            "Content-Type" => "application/json")
          raise "inference HTTP #{response.code}" unless response.code == "200"
          text = response.body
          replies = text.lines.filter_map do |line|
            next unless line.start_with?("data: {")
            JSON.parse(line.delete_prefix("data: ")).dig("choices", 0, "delta", "content")
          end.join
          raise "empty model response" if replies.strip.empty?
          client.write("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: #{text.bytesize}\r\n\r\n#{text}")
          return replies
        end
        history = JSON.generate(body.fetch("messages"))
        raise "lost context" if previous && !history.include?(previous)
        raise "missing tool output" if turn == 1 && !history.include?(expected)
        delta = turn.zero? ? {role: "assistant", tool_calls: [{index: 0, id: "call_#{id}", type: "function",
          function: {name: external ? "lookup" : "read", arguments: external ? "{}" : JSON.generate(path: file)}}]} : {role: "assistant", content: "REPLY_#{id}"}
        text = [[delta, nil], [{}, turn.zero? ? "tool_calls" : "stop"]].map do |part, reason|
          data = {id: "fixture", object: "chat.completion.chunk", created: 0, model: "fixture",
            choices: [{index: 0, delta: part, finish_reason: reason}],
            usage: {prompt_tokens: 20, completion_tokens: 10, total_tokens: 30}}
          "data: #{JSON.generate(data)}\n\n"
        end.join + "data: [DONE]\n\n"
        client.write("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: #{text.bytesize}\r\n\r\n#{text}")
      ensure
        client.close
      end
    end
  end

end
