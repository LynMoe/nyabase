import { Controller, Get, Query } from '@nestjs/common';
import { zUserDirectoryQuery, type UserDirectoryEntryDto } from '@nyabase/common';
import { UsersService } from './users.service.js';

/**
 * The people on the platform, for every signed-in user: who a container can
 * be shared with (`UsersService.searchDirectory`).
 */
@Controller('user-directory')
export class UserDirectoryController {
  constructor(private readonly users: UsersService) {}

  @Get()
  search(@Query() query: Record<string, unknown>): Promise<UserDirectoryEntryDto[]> {
    return this.users.searchDirectory(zUserDirectoryQuery.parse(query).q);
  }
}
