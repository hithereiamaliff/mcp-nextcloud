import { BaseNextcloudClient } from './base.js';
import { AddressBook, Contact } from '../models/contacts.js';
import { XMLParser } from 'fast-xml-parser';

export class ContactsClient extends BaseNextcloudClient {
  private xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    allowBooleanAttributes: true,
    // Keep all values as strings: an address book named "007" must not become the number 7.
    parseTagValue: false,
  });

  public async listAddressBooks(): Promise<AddressBook[]> {
    const propfindXml = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:c="urn:ietf:params:xml:ns:carddav">
  <d:prop>
    <d:displayname />
    <d:resourcetype />
    <c:addressbook-description />
    <cs:getctag />
  </d:prop>
</d:propfind>`;

    const response = await this.makeWebDAVRequest({
      method: 'PROPFIND',
      url: '/remote.php/dav/addressbooks/users/{username}/',
      data: propfindXml,
      headers: {
        'Depth': '1',
      },
    });

    // The response lists every address book of the account, the default "contacts" book
    // included, so do not add a made-up "contacts" book when it is empty or the request fails:
    // Nextcloud does not recreate a deleted default book, and using one that is missing fails.
    return this.parseAddressBooksResponse(response);
  }

  public async createAddressBook(
    displayName: string,
    description: string
  ): Promise<AddressBook> {
    // Generate a unique addressbook ID
    const addressBookId = `addressbook-${Date.now()}`;
    
    const mkcolXml = `<?xml version="1.0" encoding="utf-8" ?>
<d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav">
  <d:set>
    <d:prop>
      <d:resourcetype>
        <d:collection />
        <c:addressbook />
      </d:resourcetype>
      <d:displayname>${xmlEscape(displayName)}</d:displayname>
      <c:addressbook-description>${xmlEscape(description)}</c:addressbook-description>
    </d:prop>
  </d:set>
</d:mkcol>`;

    await this.makeWebDAVRequest({
      method: 'MKCOL',
      url: `/remote.php/dav/addressbooks/users/{username}/${addressBookId}/`,
      data: mkcolXml,
    });

    return {
      id: addressBookId,
      displayName,
      description,
      ctag: '',
    };
  }

  public async deleteAddressBook(addressBookId: string): Promise<void> {
    await this.makeWebDAVRequest({
      method: 'DELETE',
      url: `/remote.php/dav/addressbooks/users/{username}/${addressBookId}/`,
    });
  }

  public async listContacts(addressBookId: string): Promise<Contact[]> {
    // Since REPORT is not supported, use PROPFIND to discover vCard files
    const propfindXml = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">
  <d:prop>
    <d:getetag />
    <d:getcontenttype />
    <card:address-data />
  </d:prop>
</d:propfind>`;

    try {
      const response = await this.makeWebDAVRequest({
        method: 'PROPFIND',
        url: `/remote.php/dav/addressbooks/users/{username}/${addressBookId}/`,
        data: propfindXml,
        headers: {
          'Depth': '1',
        },
      });

      return this.parseContactsResponse(response);
    } catch (error) {
      return [];
    }
  }

  public async createContact(
    addressBookId: string,
    contact: Partial<Contact>
  ): Promise<Contact> {
    // Generate a unique contact ID
    const contactId = `contact-${Date.now()}.vcf`;
    
    // Create vCard content
    const vcard = this.createVCard(contact);

    await this.makeWebDAVRequest({
      method: 'PUT',
      url: `/remote.php/dav/addressbooks/users/{username}/${addressBookId}/${contactId}`,
      data: vcard,
      headers: {
        'Content-Type': 'text/vcard; charset=utf-8',
      },
    });

    return {
      id: contactId,
      addressBookId,
      ...contact,
    };
  }

  public async deleteContact(
    addressBookId: string,
    contactId: string
  ): Promise<void> {
    await this.makeWebDAVRequest({
      method: 'DELETE',
      url: `/remote.php/dav/addressbooks/users/{username}/${addressBookId}/${contactId}`,
    });
  }

  private parseAddressBooksResponse(xmlResponse: string): AddressBook[] {
    try {
      const parsed = this.xmlParser.parse(xmlResponse);
      const addressBooks: AddressBook[] = [];

      // Navigate to the multistatus responses
      const multistatus = parsed['d:multistatus'] || parsed.multistatus;
      if (!multistatus || !multistatus['d:response']) {
        return [];
      }

      const responses = Array.isArray(multistatus['d:response'])
        ? multistatus['d:response']
        : [multistatus['d:response']];

      for (const response of responses) {
        const href = response['d:href'] || '';
        const prop = foundProps(response);

        if (!prop) continue;

        const resourcetype = prop['d:resourcetype'];

        // Check if this is an addressbook - try different namespace variations
        const isAddressbook = resourcetype && (
          resourcetype['c:addressbook'] !== undefined ||
          resourcetype['card:addressbook'] !== undefined ||
          resourcetype.addressbook !== undefined
        );
        
        if (isAddressbook) {
          const displayname = xmlText(prop['d:displayname']);
          const description = xmlText(prop['c:addressbook-description'] ||
                             prop['card:addressbook-description']);
          const ctag = xmlText(prop['cs:getctag'] ||
                      prop['x1:getctag'] ||
                      prop.getctag);

          // Extract addressbook ID from href
          const pathParts = href.split('/');
          const id = pathParts[pathParts.length - 2] || pathParts[pathParts.length - 1];

          if (id && id !== 'users' && id !== this.username) {
            addressBooks.push({
              id,
              displayName: displayname,
              description,
              ctag,
            });
          }
        }
      }

      return addressBooks;
    } catch (error) {
      return [];
    }
  }

  private parseContactsResponse(xmlResponse: string): Contact[] {
    try {
      const parsed = this.xmlParser.parse(xmlResponse);
      const contacts: Contact[] = [];

      // Try different namespace variations for multistatus
      const multistatus = parsed['d:multistatus'] ||
                         parsed['D:multistatus'] ||
                         parsed.multistatus;
      
      if (!multistatus) {
        return [];
      }

      const responses = multistatus['d:response'] ||
                       multistatus['D:response'] ||
                       multistatus.response;

      if (!responses) {
        return [];
      }

      const responseArray = Array.isArray(responses) ? responses : [responses];

      for (const response of responseArray) {
        const href = response['d:href'] ||
                    response['D:href'] ||
                    response.href || '';
        
        const prop = foundProps(response);

        if (!prop) {
          continue;
        }

        const addressData = prop['c:address-data'] ||
                           prop['C:address-data'] ||
                           prop['card:address-data'] ||
                           prop['address-data'];

        if (addressData && href.endsWith('.vcf')) {
          // Decode HTML entities
          const decodedVCard = this.decodeHtmlEntities(addressData);
          const contact = this.parseVCard(decodedVCard);
          const pathParts = href.split('/');
          const id = pathParts[pathParts.length - 1];
          const etag = prop['d:getetag'] ||
                      prop['D:getetag'] ||
                      prop.getetag || '';
          contacts.push({
            id,
            etag,
            uri: href,
            ...contact
          });
        }
      }

      return contacts;
    } catch (error) {
      return [];
    }
  }

  private parseVCard(vcardData: string): Partial<Contact> {
    const contact: Partial<Contact> = {};
    const lines = vcardData.split(/\r?\n/);

    for (const line of lines) {
      const [property, value] = line.split(':');
      if (!property || !value) continue;

      const propName = property.split(';')[0];

      switch (propName) {
        case 'FN':
          contact.fn = value;
          break;
        case 'EMAIL':
          if (!contact.email) contact.email = [];
          contact.email.push(value);
          break;
        case 'TEL':
          if (!contact.tel) contact.tel = [];
          contact.tel.push(value);
          break;
        case 'ADR':
          if (!contact.adr) contact.adr = [];
          contact.adr.push(value);
          break;
        case 'ORG':
          if (!contact.org) contact.org = [];
          contact.org.push(value);
          break;
        case 'NOTE':
          contact.note = value;
          break;
      }
    }

    return contact;
  }

  private createVCard(contact: Partial<Contact>): string {
    let vcard = 'BEGIN:VCARD\nVERSION:3.0\n';

    if (contact.fn) {
      vcard += `FN:${contact.fn}\n`;
    }

    if (contact.email) {
      for (const email of contact.email) {
        vcard += `EMAIL:${email}\n`;
      }
    }

    if (contact.tel) {
      for (const tel of contact.tel) {
        vcard += `TEL:${tel}\n`;
      }
    }

    if (contact.adr) {
      for (const adr of contact.adr) {
        vcard += `ADR:${adr}\n`;
      }
    }

    if (contact.org) {
      for (const org of contact.org) {
        vcard += `ORG:${org}\n`;
      }
    }

    if (contact.note) {
      vcard += `NOTE:${contact.note}\n`;
    }

    vcard += 'END:VCARD';
    return vcard;
  }

  private decodeHtmlEntities(str: string): string {
    return str
      .replace(/&#13;/g, '\r')
      .replace(/&#10;/g, '\n')
      .replace(/&#9;/g, '\t')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'); // This should be last
  }
}

/**
 * The properties a <d:response> reports as found. Nextcloud answers a PROPFIND with one
 * <d:propstat> per status: "200 OK" for the properties a resource has and "404 Not Found" for
 * those it lacks (such as the description of an address book that has none), so propstat is an
 * array whenever a requested property is missing.
 */
function foundProps(response: Record<string, any>): Record<string, any> | undefined {
  const propstat = response['d:propstat'] || response['D:propstat'] || response.propstat;
  const propstats: Record<string, any>[] = Array.isArray(propstat) ? propstat : propstat ? [propstat] : [];
  for (const candidate of propstats) {
    const status = xmlText(candidate['d:status'] || candidate['D:status'] || candidate.status);
    const prop = candidate['d:prop'] || candidate['D:prop'] || candidate.prop;
    if (/^HTTP\/\S+\s+2\d\d\b/.test(status.trim()) && prop && typeof prop === 'object') {
      return prop;
    }
  }
  return undefined;
}

/**
 * The text of a parsed XML element, or '' if it is missing or empty. An element with attributes
 * parses into an object: Nextcloud sends the ctag as
 * <x1:getctag xmlns:x1="http://calendarserver.org/ns/">2</x1:getctag>, which becomes
 * { '#text': '2', '@_xmlns:x1': 'http://calendarserver.org/ns/' }.
 */
function xmlText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && '#text' in value) {
    return xmlText((value as Record<string, unknown>)['#text']);
  }
  return '';
}

/** Escapes text for an XML request body, so that names such as "Friends & Family" stay valid XML. */
function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}