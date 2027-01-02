import { createTransport } from "nodemailer";
import { expect, it } from "vitest";
import { EmailAdapter } from "../src/channels/email.js";
import type { Ticket } from "../src/types.js";

it("sends only to the requester's address, whatever their display name contains", async () => {
  // Builds the message with the real mail library, without connecting anywhere.
  const mail = createTransport({ streamTransport: true });
  const recipients: unknown[] = [];
  const adapter = new EmailAdapter({ sendMail: async (options) => void recipients.push((await mail.sendMail(options)).envelope.to) }, "help@msp.example");
  const names = ["Pat", "Pat\\", 'Pat" <other@bad.example>, "', "Pat; other@bad.example", "x: other@bad.example;", "Pat (a (b) other@bad.example", "Pat\n<other@bad.example>"];
  for (const name of names) {
    await adapter.send({ number: 1, title: "VPN", requester_name: name, requester_email: "pat@contoso.example", channel_ref: {} } as unknown as Ticket, "Hello");
  }
  expect(recipients).toEqual(names.map(() => ["pat@contoso.example"]));
});
