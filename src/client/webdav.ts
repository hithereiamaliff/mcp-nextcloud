import { BaseNextcloudClient } from './base.js';
import { encodeFilePath, encodeSegment, filePathFromHref } from '../utils/webdav-path.js';

export class WebDAVClient extends BaseNextcloudClient {
  public async listDirectory(path: string): Promise<any> {
    return this.makeRequest<any>({
      method: 'PROPFIND',
      url: this.fileUrl(path),
    });
  }

  public async readFile(path: string): Promise<string> {
    return this.makeRequest<string>({
      method: 'GET',
      url: this.fileUrl(path),
    });
  }

  public async writeFile(path: string, content: string): Promise<void> {
    await this.makeRequest<void>({
      method: 'PUT',
      url: this.fileUrl(path),
      data: content,
    });
  }

  public async createDirectory(path: string): Promise<void> {
    await this.makeRequest<void>({
      method: 'MKCOL',
      url: this.fileUrl(path),
    });
  }

  public async deleteResource(path: string): Promise<void> {
    await this.makeRequest<void>({
      method: 'DELETE',
      url: this.fileUrl(path),
    });
  }

  /**
   * Recursively list all files from a directory
   */
  public async listDirectoryRecursive(
    path: string,
    maxDepth: number = 10
  ): Promise<any[]> {
    const allFiles: any[] = [];
    await this.listDirectoryRecursiveInternal(path, allFiles, 0, maxDepth);
    return allFiles;
  }

  /**
   * Get detailed file metadata using PROPFIND
   */
  public async getFileMetadata(path: string): Promise<any> {
    return this.makeRequest<any>({
      method: 'PROPFIND',
      url: this.fileUrl(path),
      headers: {
        'Depth': '0'
      }
    });
  }

  /**
   * Check if file exists
   */
  public async fileExists(path: string): Promise<boolean> {
    // Built outside the try, so an invalid path is reported instead of read as "does not exist".
    const url = this.fileUrl(path);
    try {
      await this.makeRequest<any>({
        method: 'HEAD',
        url,
      });
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Get file content with size limits for search
   */
  public async readFileForSearch(
    path: string,
    maxSize: number = 1024 * 1024
  ): Promise<string> {
    try {
      // First check file size if possible
      const metadata = await this.getFileMetadata(path);
      
      // If we can get size info and it's too large, throw error
      if (metadata && metadata.size && metadata.size > maxSize) {
        throw new Error(`File too large for search: ${metadata.size} bytes`);
      }
      
      // Read the file content
      return await this.readFile(path);
    } catch (error) {
      throw error;
    }
  }

  /**
   * Internal recursive directory listing
   */
  private async listDirectoryRecursiveInternal(
    path: string,
    allFiles: any[],
    currentDepth: number,
    maxDepth: number
  ): Promise<void> {
    if (currentDepth > maxDepth) {
      return;
    }

    try {
      const contents = await this.listDirectory(path);
      
      // Handle different response formats
      let items: any[] = [];
      if (Array.isArray(contents)) {
        items = contents;
      } else if (contents && typeof contents === 'object') {
        if (contents.items && Array.isArray(contents.items)) {
          items = contents.items;
        } else {
          items = [contents];
        }
      }

      for (const item of items) {
        allFiles.push({
          ...item,
          depth: currentDepth
        });

        // If it's a directory and we haven't reached max depth, recurse
        if (item.isDirectory && currentDepth < maxDepth) {
          // Hrefs are percent-encoded: decode them to a plain path, which listDirectory encodes again.
          const itemPath = item.path || (item.href ? filePathFromHref(item.href) : `${path}/${item.name}`);
          if (!itemPath) {
            continue; // the href is not inside the user's files
          }
          await this.listDirectoryRecursiveInternal(
            itemPath,
            allFiles,
            currentDepth + 1,
            maxDepth
          );
        }
      }
    } catch (error) {
      console.warn(`Failed to list directory ${path}:`, error);
      // Continue with other directories even if one fails
    }
  }

  /**
   * URL of a file or folder in the user's files. The path is checked and each folder and file
   * name is percent-encoded (see encodeFilePath), so the URL cannot leave
   * /remote.php/dav/files/<user>/: a path with "." or ".." segments, "\", "%" or control
   * characters throws an InvalidPathError before any request is sent.
   */
  private fileUrl(path: string): string {
    const user = encodeSegment(this.username, 'Nextcloud username');
    return `/remote.php/dav/files/${user}/${encodeFilePath(path)}`;
  }
}