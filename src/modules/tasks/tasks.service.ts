import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Task } from './entities/task.entity';
import { CreateTaskDto } from './dto/create-task.dto';
import { UpdateTaskDto } from './dto/update-task.dto';
import { TaskFilterDto } from './dto/task-filter.dto';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { TaskStatus } from './enums/task-status.enum';

@Injectable()
export class TasksService {
  constructor(
    @InjectRepository(Task)
    private tasksRepository: Repository<Task>,
    @InjectQueue('task-processing')
    private taskQueue: Queue,
  ) { }

  async create(createTaskDto: CreateTaskDto): Promise<Task> {
    return await this.tasksRepository.manager.transaction(async (manager) => {
      const task = this.tasksRepository.create(createTaskDto);
      const savedTask = await manager.save(task);

      try {
        await this.taskQueue.add('task-status-update', {
          taskId: savedTask.id,
          status: savedTask.status,
        });
      } catch (err) {
        // Handle queue error without failing transaction
        console.error('Failed to queue task status update:', err);
      }

      return savedTask;
    });
  }


  async findAll(filterDto: TaskFilterDto): Promise<Task[]> {
    return this.tasksRepository.find({
      where: {
        status: filterDto.status,
      },
      relations: ['user', 'comments'],  // eager load related entities to avoid N+1
      skip: filterDto.skip,
      take: filterDto.limit,
    });
  }

  async findOne(id: string): Promise<Task> {
    // Just fetch once; check result
    const task = await this.tasksRepository.findOne({
      where: { id },
      relations: ['user'],
    });

    if (!task) {
      throw new NotFoundException(`Task with ID ${id} not found`);
    }

    return task;
  }

  async update(id: string, updateTaskDto: UpdateTaskDto): Promise<Task> {
    return await this.tasksRepository.manager.transaction(async (manager) => {
      // Use transaction-wide retrieval to stay consistent
      const task = await manager.findOne(Task, { where: { id } });
      if (!task) throw new NotFoundException(`Task with ID ${id} not found`);

      const originalStatus = task.status;

      // Merge updates safely
      Object.assign(task, updateTaskDto);

      const updatedTask = await manager.save(Task, task);

      if (originalStatus !== updatedTask.status) {
        try {
          await this.taskQueue.add('task-status-update', {
            taskId: updatedTask.id,
            status: updatedTask.status,
          });
        } catch (err) {
          // Print error to console without stopping the transaction
          console.error('Failed to queue task status update:', err);
        }
      }

      return updatedTask;
    });
  }


  async remove(id: string): Promise<void> {
    // Delete by id directly; one DB call
    const result = await this.tasksRepository.delete({ id });
    if (result.affected === 0) {
      throw new NotFoundException(`Task with ID ${id} not found`);
    }
  }

  async findByStatus(status: TaskStatus): Promise<Task[]> {
    return this.tasksRepository.find({ where: { status } });
  }

  async updateStatus(id: string, status: string): Promise<Task> {
    // This method will be called by the task processor
    const task = await this.findOne(id);
    task.status = status as any;
    return this.tasksRepository.save(task);
  }

  async findAllWithFilters(filterDto: TaskFilterDto): Promise<{ data: Task[]; count: number }> {
    const query = this.tasksRepository.createQueryBuilder('task')
      .leftJoinAndSelect('task.user', 'user')
      .leftJoinAndSelect('task.comments', 'comments');

    // Add filter conditions dynamically
    if (filterDto.status) {
      query.andWhere('task.status = :status', { status: filterDto.status });
    }
    if (filterDto.priority) {
      query.andWhere('task.priority = :priority', { priority: filterDto.priority });
    }
    if (filterDto.userId) {
      query.andWhere('task.userId = :userId', { userId: filterDto.userId });
    }
    if (filterDto.search) {
      query.andWhere('(task.title ILIKE :search OR task.description ILIKE :search)', { search: `%${filterDto.search}%` });
    }
    if (filterDto.createdAfter) {
      query.andWhere('task.createdAt >= :createdAfter', { createdAfter: filterDto.createdAfter });
    }
    if (filterDto.createdBefore) {
      query.andWhere('task.createdAt <= :createdBefore', { createdBefore: filterDto.createdBefore });
    }

    // Pagination
    const page = filterDto.page ? Number(filterDto.page) : 1;
    const limit = filterDto.limit ? Number(filterDto.limit) : 10;
    query.skip((page - 1) * limit).take(limit);

    // Fetch the data and total count efficiently
    const [data, count] = await query.getManyAndCount();

    return { data, count };
  }

  async getStatistics() {
    const result = await this.tasksRepository
      .createQueryBuilder('task')
      .select([
        'COUNT(*) AS total',
        `COUNT(*) FILTER (WHERE task.status = 'COMPLETED') AS completed`,
        `COUNT(*) FILTER (WHERE task.status = 'IN_PROGRESS') AS inProgress`,
        `COUNT(*) FILTER (WHERE task.status = 'PENDING') AS pending`,
        `COUNT(*) FILTER (WHERE task.priority = 'HIGH') AS highPriority`
      ])
      .getRawOne();

    return {
      total: Number(result.total),
      completed: Number(result.completed),
      inProgress: Number(result.inprogress),
      pending: Number(result.pending),
      highPriority: Number(result.highpriority)
    };
  }

  async checkExists(id: string): Promise<void> {
    const exists = await this.tasksRepository.exist({ where: { id } });
    if (!exists) {
      throw new NotFoundException(`Task with ID ${id} not found`);
    }
  }

  async batchProcess(taskIds: string[], action: string): Promise<any[]> {
    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      throw new BadRequestException('Task IDs array must be provided');
    }

    const results: any[] = [];
    try {
      switch (action) {
        case 'complete':
          // Bulk update status for all tasks in one DB query
          const completeResult = await this.tasksRepository
            .createQueryBuilder()
            .update(Task)
            .set({ status: TaskStatus.COMPLETED })
            .where({ id: In(taskIds) })
            .execute();
          taskIds.forEach(taskId => {
            results.push({ taskId, success: true, action: 'complete' });
          });
          break;

        case 'delete':
          // Bulk delete all tasks in one DB query
          const deleteResult = await this.tasksRepository
            .createQueryBuilder()
            .delete()
            .from(Task)
            .where({ id: In(taskIds) })
            .execute();
          taskIds.forEach(taskId => {
            results.push({ taskId, success: true, action: 'delete' });
          });
          break;

        default:
          throw new BadRequestException(`Unknown action: ${action}`);
      }
    } catch (error) {
      // If bulk operation fails, add error object for each taskId
      taskIds.forEach(taskId => {
        results.push({
          taskId,
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      });
    }

    return results;
  }
}
