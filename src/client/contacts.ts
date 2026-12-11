import { BaseNextcloudClient } from './base.js';
import { AddressBook, Contact } from '../models/contacts.js';
import { XMLParser } from 'fast-xml-parser';
import { assertSafeId, davSegment, lastPathSegment } from '../utils/dav-path.js';

export class ContactsClient extends BaseNextcloudClient {
  private xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    allowBooleanAttributes: true,
  });

  // Every URL is built here, so that ids from the model are validated and encoded and can
  // never address anything outside the user's address books.
  private addressBookHomePath(): string {
    return `/remote.php/dav/addressbooks/users/${encodeURIComponent(this.username)}/`;
  }

  private addressBookPath(addressBookId: string): string {
    return `${this.addressBookHomePath()}${davSegment(addressBookId, 'addressBookId')}/`;
  }

  private contactPath(addressBookId: string, contactId: string): string {
    return `${this.addressBookPath(addressBookId)}${davSegment(contactId, 'contactId')}`;
  }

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

    // Failures (wrong password, server down) are reported as errors, not as a default address book.
    const response = await this.makeWebDAVRequest({
      method: 'PROPFIND',
      url: this.addressBookHomePath(),
      data: propfindXml,
      headers: {
        'Depth': '1',
      },
    }, 'list address books');

    const addressBooks = this.parseAddressBooksResponse(response);

    // If no address books found, assume default "contacts" exists
    if (addressBooks.length === 0) {
      return [{
        id: 'contacts',
        displayName: 'Contacts',
        description: 'Default address book',
        ctag: '',
      }];
    }

    return addressBooks;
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
      <d:displayname>${displayName}</d:displayname>
      <c:addressbook-description>${description}</c:addressbook-description>
    </d:prop>
  </d:set>
</d:mkcol>`;

    await this.makeWebDAVRequest({
      method: 'MKCOL',
      url: this.addressBookPath(addressBookId),
      data: mkcolXml,
    }, `create address book "${displayName}"`);

    return {
      id: addressBookId,
      displayName,
      description,
      ctag: '',
    };
  }

  public async deleteAddressBook(addressBookId: string): Promise<void> {
    const addressBook = assertSafeId(addressBookId, 'addressBookId');
    await this.makeWebDAVRequest({
      method: 'DELETE',
      url: this.addressBookPath(addressBook),
    }, `delete address book "${addressBook}"`);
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

    // Failures (unknown address book, invalid id) are reported as errors, not as an empty list.
    const addressBook = assertSafeId(addressBookId, 'addressBookId');
    const response = await this.makeWebDAVRequest({
      method: 'PROPFIND',
      url: this.addressBookPath(addressBook),
      data: propfindXml,
      headers: {
        'Depth': '1',
      },
    }, `list contacts of address book "${addressBook}"`);

    return this.parseContactsResponse(response);
  }

  public async createContact(
    addressBookId: string,
    contact: Partial<Contact>
  ): Promise<Contact> {
    const addressBook = assertSafeId(addressBookId, 'addressBookId');

    // Generate a unique contact ID
    const contactId = `contact-${Date.now()}.vcf`;

    // Create vCard content
    const vcard = this.createVCard(contact);

    await this.makeWebDAVRequest({
      method: 'PUT',
      url: this.contactPath(addressBook, contactId),
      data: vcard,
      headers: {
        'Content-Type': 'text/vcard; charset=utf-8',
      },
    }, `create a contact in address book "${addressBook}"`);

    return {
      id: contactId,
      addressBookId: addressBook,
      ...contact,
    };
  }

  public async deleteContact(
    addressBookId: string,
    contactId: string
  ): Promise<void> {
    const addressBook = assertSafeId(addressBookId, 'addressBookId');
    const id = assertSafeId(contactId, 'contactId');
    await this.makeWebDAVRequest({
      method: 'DELETE',
      url: this.contactPath(addressBook, id),
    }, `delete contact "${id}" from address book "${addressBook}"`);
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
        const propstat = response['d:propstat'];
        
        if (!propstat || !propstat['d:prop']) continue;

        const prop = propstat['d:prop'];
        const resourcetype = prop['d:resourcetype'];

        // Check if this is an addressbook - try different namespace variations
        const isAddressbook = resourcetype && (
          resourcetype['c:addressbook'] !== undefined ||
          resourcetype['card:addressbook'] !== undefined ||
          resourcetype.addressbook !== undefined
        );
        
        if (isAddressbook) {
          const displayname = prop['d:displayname'] || '';
          const description = prop['c:addressbook-description'] ||
                             prop['card:addressbook-description'] || '';
          const ctag = prop['cs:getctag'] ||
                      prop['x1:getctag'] ||
                      prop.getctag || '';

          // Extract addressbook ID from href (decoded, so it can be passed back as addressBookId)
          const id = lastPathSegment(href);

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
        
        const propstat = response['d:propstat'] ||
                        response['D:propstat'] ||
                        response.propstat;
        
        if (!propstat) {
          continue;
        }

        const prop = propstat['d:prop'] ||
                    propstat['D:prop'] ||
                    propstat.prop;
                    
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
          // Decoded, so it can be passed back as contactId
          const id = lastPathSegment(href);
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